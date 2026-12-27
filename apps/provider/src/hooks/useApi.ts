/**
 * Generic data fetching hooks with loading, error, refresh support.
 */
import { useState, useEffect, useCallback, useRef } from "react";
import { DeviceEventEmitter } from "react-native";
import type { ApiError } from "@beautonomi/types";
import type { ApiClientRequestBody } from "@beautonomi/api";
import { api } from "@/lib/api-client";
import { getApiErrorMessage } from "@/lib/api-error";
import { captureApiFailure } from "@/lib/sentry";
import {
  buildApiCacheKey,
  isNeverCachePath,
  prefetchApi,
  MONEY_SURFACE_STALE_TIME_MS,
  MONEY_SURFACE_TIMEOUT_MS,
} from "@/lib/api-cache-helpers";
import {
  responseCache,
  inflightRequests,
  pruneResponseCache,
  clearApiCache,
  invalidateApiCacheForPath,
  invalidateOrdersAndReturnsCache,
  invalidateServicesCache,
} from "@/lib/api-response-cache";
import { emitProviderServicesCatalogChanged } from "@/lib/provider-services-catalog-events";
import { useAuth } from "@/providers/AuthProvider";
import {
  ACTIVE_PROVIDER_CHANGED_EVENT,
  getActiveProviderApiHint,
} from "@/lib/active-provider-api-hint";

export { clearApiCache, prefetchApi, MONEY_SURFACE_STALE_TIME_MS, MONEY_SURFACE_TIMEOUT_MS };

const DEFAULT_LOADING_TIMEOUT_MS = 15000;
/**
 * `timeoutMs` also drives the "Taking too long?" hint, but aborting the fetch that
 * early throws away responses the server is about to deliver: under load, reads
 * routinely land at 20–30s, and an abort + refetch only adds to the congestion.
 */
const MIN_REQUEST_TIMEOUT_MS = 30_000;
/** In-memory reuse — show cached data instantly; silent refresh on resume keeps UI stable. */
const DEFAULT_STALE_TIME_MS = 5 * 60 * 1000;
const RESUME_REFETCH_JITTER_BUCKETS = 16;
const RESUME_REFETCH_JITTER_MS = 120;

function isTransientFetchErrorCode(code: string | null | undefined): boolean {
  return code === "CANCELLED" || code === "TIMEOUT" || code === "NETWORK_ERROR";
}

/** Idempotent GETs on booking create surfaces — one automatic retry after TIMEOUT. */
function shouldRetryTimeoutOnce(path: string): boolean {
  const prefixes = [
    "/api/provider/team",
    "/api/provider/services",
    "/api/provider/packages",
    "/api/provider/group-bookings",
    "/api/provider/bookings/available-slots",
  ];
  return prefixes.some((p) => path.startsWith(p));
}

/**
 * `CANCELLED` is only ever emitted by our own `abortInFlightRequests()` when the app
 * backgrounds, and `AuthProvider` guarantees a `beautonomi:app:focus` refetch on resume.
 * Staying silent there is correct. `TIMEOUT` / `NETWORK_ERROR` have no such guaranteed
 * recovery, so they must reach the UI when there is no data to fall back on — otherwise
 * the screen renders an "empty" state that is indistinguishable from "no records".
 */
function isDeliberatelyCancelledCode(code: string | null | undefined): boolean {
  return code === "CANCELLED";
}

function resumeRefetchJitterMs(cacheKey: string): number {
  let hash = 0;
  for (let i = 0; i < cacheKey.length; i += 1) {
    hash = (hash + cacheKey.charCodeAt(i)) % RESUME_REFETCH_JITTER_BUCKETS;
  }
  return hash * RESUME_REFETCH_JITTER_MS;
}

interface CacheEntry<T> {
  data: T | null;
  error: string | null;
  errorCode: string | null;
  expiresAt: number;
}

interface UseApiOptions {
  enabled?: boolean;
  /** After this many ms while loading, timedOut becomes true so UI can show "Retry" */
  timeoutMs?: number;
  /** Keep response in memory for this duration to reduce remount refetch churn. */
  staleTimeMs?: number;
  /** Silent revalidate every time the screen gains focus (money / ledger surfaces). */
  revalidateOnFocus?: boolean;
}

interface UseApiResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  /** API `error.code` when the server returned a structured error (e.g. SUBSCRIPTION_REQUIRED). */
  errorCode: string | null;
  /** True when loading has exceeded timeoutMs; show "Taking too long? Retry" and call refresh */
  timedOut: boolean;
  refresh: () => Promise<void>;
  /** Background revalidate that keeps current data on screen (no spinner). */
  silentRefresh: () => void;
  mutate: (newData: T) => void;
}

export function useApi<T>(path: string, options: UseApiOptions = {}): UseApiResult<T> {
  const {
    enabled = true,
    timeoutMs = DEFAULT_LOADING_TIMEOUT_MS,
    staleTimeMs = DEFAULT_STALE_TIME_MS,
    revalidateOnFocus = false,
  } = options;
  const { session } = useAuth();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  /**
   * A 403 means the session lacks the role this path requires, which no amount
   * of resuming or reconnecting can change — role-gated endpoints were otherwise
   * re-requested on every foreground and network recovery for as long as the
   * user lacked the role. Explicit `refresh()` still retries, and a new cache
   * key (sign-in / account switch) clears it.
   */
  const forbiddenRef = useRef(false);
  const [orgHint, setOrgHint] = useState<string | null>(() => getActiveProviderApiHint());

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      ACTIVE_PROVIDER_CHANGED_EVENT,
      (payload?: { providerId?: string | null }) => {
        setOrgHint(payload?.providerId ?? getActiveProviderApiHint());
      },
    );
    return () => {
      try {
        (sub as unknown as { remove?: () => void } | undefined)?.remove?.();
      } catch {
        // ignore
      }
    };
  }, []);

  const cacheKey = buildApiCacheKey(session?.user?.id, path, orgHint);
  // Payment / checkout state must never be served from a stale entry, so those
  // paths read and write nothing. In-flight dedupe still applies (same tick).
  const cacheable = !isNeverCachePath(path);

  // `silent=true` → background refresh: never show loading spinner if we
  // already have data. The WhatsApp/Airbnb pattern — show what we know,
  // swap it for fresh data when the network responds.
  const fetchData = useCallback(async (silent = false) => {
    if (!enabled) {
      setLoading(false);
      setErrorCode(null);
      return;
    }
    const id = ++requestIdRef.current;
    try {
      setTimedOut(false);

      const now = Date.now();
      const cached = cacheable
        ? (responseCache.get(cacheKey) as CacheEntry<T> | undefined)
        : undefined;
      if (!silent && cached && cached.expiresAt > now) {
        if (!mountedRef.current || id !== requestIdRef.current) return;
        setData(cached.data);
        setError(cached.error);
        setErrorCode(cached.errorCode ?? null);
        setLoading(false);
        return;
      }

      // Only show the loading spinner when we don't already have usable data.
      const hasExistingData = cached?.data != null;
      if (silent && hasExistingData) {
        if (!mountedRef.current || id !== requestIdRef.current) return;
        setData(cached!.data);
        setError(cached!.error);
        setErrorCode(cached!.errorCode ?? null);
        // Background refresh — keep showing existing data, no spinner.
      } else if (silent && cached && cached.expiresAt > now) {
        // Warm cache but empty payload — nothing to show while refreshing.
      } else {
        setLoading(true);
        setError(null);
        setErrorCode(null);
      }

      const inflight = inflightRequests.get(cacheKey) as
        | Promise<{ data: T | null; error: string | null; errorCode: string | null }>
        | undefined;
      const requestPromise =
        inflight ??
        (async () => {
          const timeoutOpt =
            timeoutMs > 0 ? { timeout: Math.max(timeoutMs, MIN_REQUEST_TIMEOUT_MS) } : undefined;
          let result = await api.get<T>(path, timeoutOpt);
          if (
            result.error &&
            (result.error as ApiError).code === "TIMEOUT" &&
            shouldRetryTimeoutOnce(path)
          ) {
            result = await api.get<T>(path, timeoutOpt);
          }
          if (result.error) {
            const e = result.error as ApiError;
            return {
              data: null,
              error: getApiErrorMessage(e, "Request failed"),
              errorCode: e.code ?? null,
            };
          }
          return { data: result.data, error: null, errorCode: null };
        })();

      if (!inflight) {
        inflightRequests.set(
          cacheKey,
          requestPromise as Promise<{ data: unknown | null; error: string | null; errorCode: string | null }>
        );
      }

      let payload: { data: T | null; error: string | null; errorCode: string | null };
      try {
        payload = await requestPromise;
      } finally {
        // Only the request creator clears the inflight map entry.
        if (!inflight) {
          inflightRequests.delete(cacheKey);
        }
      }
      if (!mountedRef.current || id !== requestIdRef.current) return;

      // Request was deliberately aborted or congested on resume — don't surface
      // an error when we can keep showing cached data.
      if (isTransientFetchErrorCode(payload.errorCode)) {
        const existing = responseCache.get(cacheKey) as CacheEntry<T> | undefined;
        const hasFallbackData = silent || existing?.data != null;
        const stayingSilent = hasFallbackData || isDeliberatelyCancelledCode(payload.errorCode);
        captureApiFailure(
          new Error(payload.error ?? "Request failed"),
          { area: "useApi", path, code: payload.errorCode },
          { uiHandled: stayingSilent },
        );
        if (stayingSilent) return;
        // Foreground timeout / network failure with nothing cached: surface a
        // retryable error rather than leaving the screen on a false empty state.
        setError(payload.error);
        setErrorCode(payload.errorCode);
        return;
      }

      forbiddenRef.current = payload.errorCode === "FORBIDDEN";

      // §Provider-launch (audit 2026-04): preserve last-known-good data on
      // refresh failure.  Screens like the calendar otherwise clear on any
      // blip (pull-to-refresh, backgrounded, flaky network) and show a
      // generic error over a previously-usable grid. We still propagate
      // the error so consumers can render a subtle banner, but we keep
      // `data` intact when we already had something cached.
      if (payload.error) {
        setError(payload.error);
        setErrorCode(payload.errorCode);
        // Only write the failure result into the response cache when we
        // don't already have a successful entry cached — this lets later
        // reads still hit the good data.
        const existing = cacheable ? responseCache.get(cacheKey) : undefined;
        if (!existing || existing.error || !existing.data) {
          if (cacheable) {
            responseCache.set(cacheKey, {
              data: null,
              error: payload.error,
              errorCode: payload.errorCode,
              expiresAt: Date.now() + staleTimeMs,
            });
          }
          setData(null);
        }
        // else: keep the previously-successful data & cached entry.
      } else {
        if (cacheable) {
          responseCache.set(cacheKey, {
            data: payload.data,
            error: null,
            errorCode: null,
            expiresAt: Date.now() + staleTimeMs,
          });
        }
        setData(payload.data);
        setErrorCode(null);
      }
      pruneResponseCache(Date.now());
    } catch (err) {
      if (!mountedRef.current || id !== requestIdRef.current) return;
      const existing = cacheable
        ? (responseCache.get(cacheKey) as CacheEntry<T> | undefined)
        : undefined;
      if (silent || existing?.data != null) return;
      setError(getApiErrorMessage(err, "Request failed"));
      setErrorCode(null);
    } finally {
      if (mountedRef.current && id === requestIdRef.current) setLoading(false);
    }
  }, [cacheKey, path, enabled, staleTimeMs, timeoutMs, cacheable]);

  useEffect(() => {
    mountedRef.current = true;
    forbiddenRef.current = false;
    const cached = cacheable
      ? (responseCache.get(cacheKey) as CacheEntry<T> | undefined)
      : undefined;
    if (!cached?.data) {
      setData(null);
      setError(null);
      setErrorCode(null);
    }
    void fetchData();
    return () => {
      mountedRef.current = false;
    };
  }, [fetchData, cacheKey, cacheable]);

  // Silent background refresh on app focus or network reconnection.
  // Always refetch on resume (stale-while-revalidate) — keep showing cached data
  // until fresh data arrives, like WhatsApp/Airbnb.
  useEffect(() => {
    if (!enabled) return;
    const onFocusOrRecover = () => {
      if (!mountedRef.current || forbiddenRef.current) return;
      const jitterMs = resumeRefetchJitterMs(cacheKey);
      setTimeout(() => {
        if (!mountedRef.current) return;
        void fetchData(true);
      }, jitterMs);
    };
    const subFocus = DeviceEventEmitter.addListener("beautonomi:app:focus", onFocusOrRecover);
    const subRecover = DeviceEventEmitter.addListener("beautonomi:network:recover", onFocusOrRecover);
    return () => {
      // Defensive: some RN runtimes return subscriptions without `remove()`.
      try {
        (subFocus as unknown as { remove?: () => void } | undefined)?.remove?.();
      } catch {
        // ignore
      }
      try {
        (subRecover as unknown as { remove?: () => void } | undefined)?.remove?.();
      } catch {
        // ignore
      }
    };
  }, [enabled, cacheKey, fetchData]);

  useEffect(() => {
    if (!enabled || !revalidateOnFocus) return;
    const onScreenFocus = () => {
      if (!mountedRef.current || forbiddenRef.current) return;
      void fetchData(true);
    };
    const sub = DeviceEventEmitter.addListener("beautonomi:app:focus", onScreenFocus);
    return () => {
      try {
        (sub as unknown as { remove?: () => void } | undefined)?.remove?.();
      } catch {
        // ignore
      }
    };
  }, [enabled, revalidateOnFocus, fetchData]);

  useEffect(() => {
    if (!loading || !timeoutMs) {
      setTimedOut(false);
      return () => {};
    }
    const t = setTimeout(() => {
      setTimedOut(true);
    }, timeoutMs);
    return () => clearTimeout(t);
  }, [loading, timeoutMs]);

  const refresh = useCallback(async () => {
    forbiddenRef.current = false;
    responseCache.delete(cacheKey);
    await fetchData();
  }, [cacheKey, fetchData]);

  const mutate = useCallback((newData: T) => {
    if (cacheable) {
      responseCache.set(cacheKey, {
        data: newData,
        error: null,
        errorCode: null,
        expiresAt: Date.now() + staleTimeMs,
      });
    }
    setData(newData);
  }, [cacheKey, staleTimeMs, cacheable]);

  const silentRefresh = useCallback(() => {
    void fetchData(true);
  }, [fetchData]);

  return { data, loading, error, errorCode, timedOut, refresh, silentRefresh, mutate };
}

const MONEY_MUTATION_TIMEOUT_MS = 120_000;
/** Group create books every participant server-side (route maxDuration 60s). */
const GROUP_CREATE_TIMEOUT_MS = 75_000;

function timeoutForMutationPath(path: string, explicit?: number): number | undefined {
  if (typeof explicit === "number") return explicit;
  if (/^\/api\/provider\/group-bookings\/?(\?|$)/.test(path)) {
    return GROUP_CREATE_TIMEOUT_MS;
  }
  if (
    /\/api\/provider\/(sales|product-sales|payouts|payments)\b/.test(path) ||
    /\/api\/payments\//.test(path) ||
    /paystack|yoco|paycloud|mark-paid|charge-saved-card/.test(path)
  ) {
    return MONEY_MUTATION_TIMEOUT_MS;
  }
  return undefined;
}

export function useApiPost<TReq extends ApiClientRequestBody, TRes>(
  path: string,
  options?: { timeout?: number },
) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const execute = useCallback(
    async (
      body: TReq,
    ): Promise<{ data: TRes | null; error: string | null; errorCode: string | null }> => {
      try {
        setLoading(true);
        setError(null);
        setErrorCode(null);
        const timeout = timeoutForMutationPath(path, options?.timeout);
        const result = await api.post<TRes>(
          path,
          body,
          timeout ? { timeout } : undefined,
        );
        if (result.error) {
          // §Provider-audit 2026-04: surface `error.code` so callers can
          // branch on specific server contracts (e.g. CONFLICT, CALENDAR_BLOCK,
          // RESOURCE_CONFLICT) instead of regex-matching the message. This
          // keeps error handling consistent with `useApiMutation`.
          const apiErr = result.error as ApiError;
          const msg = getApiErrorMessage(apiErr, "Request failed");
          if (mountedRef.current) {
            setError(msg);
            setErrorCode(apiErr.code ?? null);
          }
          return { data: null, error: msg, errorCode: apiErr.code ?? null };
        }
        return { data: result.data, error: null, errorCode: null };
      } catch (err) {
        const msg = getApiErrorMessage(err, "Request failed");
        if (mountedRef.current) {
          setError(msg);
          setErrorCode(null);
        }
        return { data: null, error: msg, errorCode: null };
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [path, options?.timeout]
  );

  return { execute, loading, error, errorCode };
}

export function useApiMutation<TRes>(method: "put" | "patch" | "post" | "delete" = "put") {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const execute = useCallback(
    async (
      path: string,
      body?: ApiClientRequestBody,
      init?: { headers?: Record<string, string> },
    ): Promise<{ data: TRes | null; error: string | null; errorCode: string | null }> => {
      try {
        setLoading(true);
        setError(null);
        let result;
        const timeout = timeoutForMutationPath(path);
        const requestOptions = {
          ...(timeout ? { timeout } : {}),
          ...(init?.headers ? { headers: init.headers } : {}),
        };
        const hasOpts = Object.keys(requestOptions).length > 0 ? requestOptions : undefined;
        if (method === "delete") {
          result = await api.delete<TRes>(path, hasOpts);
        } else if (method === "patch") {
          result = await api.patch<TRes>(path, body, hasOpts);
        } else if (method === "post") {
          result = await api.post<TRes>(path, body, hasOpts);
        } else {
          result = await api.put<TRes>(path, body, hasOpts);
        }
        if (result.error) {
          const apiErr = result.error as ApiError;
          const msg = getApiErrorMessage(apiErr, "Request failed");
          if (mountedRef.current) setError(msg);
          return { data: null, error: msg, errorCode: apiErr.code ?? null };
        }
        if (path.includes("/api/provider/services")) {
          invalidateServicesCache();
          emitProviderServicesCatalogChanged();
        } else if (
          path.includes("/api/provider/product-orders") ||
          path.includes("/api/provider/returns")
        ) {
          invalidateOrdersAndReturnsCache();
        } else {
          invalidateApiCacheForPath(path);
        }
        return { data: result.data, error: null, errorCode: null };
      } catch (err) {
        const msg = getApiErrorMessage(err, "Request failed");
        if (mountedRef.current) setError(msg);
        return { data: null, error: msg, errorCode: null };
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [method]
  );

  return { execute, loading, error };
}
