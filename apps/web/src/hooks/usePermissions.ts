"use client";

import { useState, useEffect, useRef } from "react";
import { fetcher } from "@/lib/http/fetcher";
import { useAuth } from "@/providers/AuthProvider";
import type { StaffPermissions } from "@/lib/auth/permissions";

interface UsePermissionsResult {
  permissions: StaffPermissions | null;
  isLoading: boolean;
  isOwner: boolean;
  /** Owner, titled manager, or staff granted team or finance access (server: isProviderOwnerOrManager). */
  isManager: boolean;
  hasPermission: (permission: keyof StaffPermissions) => boolean;
  hasAnyPermission: (permissions: (keyof StaffPermissions)[]) => boolean;
  hasAllPermissions: (permissions: (keyof StaffPermissions)[]) => boolean;
}

// Cache permissions to survive tab switches and temporary role loss
const permissionsCache = new Map<string, { permissions: StaffPermissions; isOwner: boolean; isManager?: boolean; timestamp: number }>();
const CACHE_DURATION = 60 * 1000;
const STORAGE_KEY = 'beautonomi_permissions_cache';
const pendingPermissionsRequests = new Map<
  string,
  Promise<{ permissions: StaffPermissions; isOwner: boolean; isManager: boolean }>
>();

// Load from localStorage on module load
if (typeof window !== 'undefined') {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed.userId && parsed.timestamp && Date.now() - parsed.timestamp < CACHE_DURATION) {
        permissionsCache.set(parsed.userId, {
          permissions: parsed.permissions,
          isOwner: parsed.isOwner,
          isManager: parsed.isManager === true,
          timestamp: parsed.timestamp,
        });
      }
    }
  } catch {
    // Ignore storage errors
  }
}

export function usePermissions(): UsePermissionsResult {
  const { user, role } = useAuth();
  const [permissions, setPermissions] = useState<StaffPermissions | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isOwner, setIsOwner] = useState(false);
  const [isManager, setIsManager] = useState(false);
  const lastUserIdRef = useRef<string | null>(null);
  const lastRoleRef = useRef<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const lastRefreshAtRef = useRef(0);

  useEffect(() => {
    const refresh = () => {
      const now = Date.now();
      if (now - lastRefreshAtRef.current < 2000) return;
      lastRefreshAtRef.current = now;
      setRefreshTick((n) => n + 1);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, CACHE_DURATION);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    const loadPermissions = async () => {
      // If no user, clear permissions
      if (!user) {
        // But check cache first - might be temporary
        if (lastUserIdRef.current) {
          const cached = permissionsCache.get(lastUserIdRef.current);
          if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
            // Keep cached permissions temporarily
            setPermissions(cached.permissions);
            setIsOwner(cached.isOwner);
            setIsManager(cached.isOwner || cached.isManager === true);
            setIsLoading(false);
            return;
          }
        }
        setPermissions(null);
        setIsOwner(false);
        setIsLoading(false);
        return;
      }

      // If role is null/undefined but we have user, might be temporary (tab switch)
      // Check if we had provider role before
      if (!role || (role !== 'provider_owner' && role !== 'provider_staff')) {
        // Check if we had provider role before - might be temporary loss
        if (lastUserIdRef.current === user.id && lastRoleRef.current && 
            (lastRoleRef.current === 'provider_owner' || lastRoleRef.current === 'provider_staff')) {
          // User had provider role before - use cached permissions
          const cached = permissionsCache.get(user.id);
          if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
            setPermissions(cached.permissions);
            setIsOwner(cached.isOwner);
            setIsManager(cached.isOwner || cached.isManager === true);
            setIsLoading(false);
            // Don't update refs - wait for role to come back
            return;
          }
        }
        
        // Not a provider or never was - clear permissions
        setPermissions(null);
        setIsOwner(false);
        setIsLoading(false);
        return;
      }

      // Update refs
      lastUserIdRef.current = user.id;
      lastRoleRef.current = role;

      // Provider owners have full access; avoid unnecessary permissions API request.
      if (role === "provider_owner") {
        const ownerCacheData = {
          permissions: {} as StaffPermissions,
          isOwner: true,
          isManager: true,
          timestamp: Date.now(),
        };
        permissionsCache.set(user.id, ownerCacheData);
        if (typeof window !== "undefined") {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
              userId: user.id,
              ...ownerCacheData,
            }));
          } catch {
            // Ignore storage errors
          }
        }
        setPermissions(ownerCacheData.permissions);
        setIsOwner(true);
        setIsManager(true);
        setIsLoading(false);
        return;
      }

      // Check cache first (memory, then localStorage)
      let cached = permissionsCache.get(user.id);
      if (!cached && typeof window !== 'undefined') {
        try {
          const stored = localStorage.getItem(STORAGE_KEY);
          if (stored) {
            const parsed = JSON.parse(stored);
            if (parsed.userId === user.id && parsed.timestamp && Date.now() - parsed.timestamp < CACHE_DURATION) {
              cached = {
                permissions: parsed.permissions,
                isOwner: parsed.isOwner,
                isManager: parsed.isManager === true,
                timestamp: parsed.timestamp,
              };
              // Restore to memory cache
              permissionsCache.set(user.id, cached);
            }
          }
        } catch {
          // Ignore storage errors
        }
      }
      
      if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
        setPermissions(cached.permissions);
        setIsOwner(cached.isOwner);
        setIsManager(cached.isOwner || cached.isManager === true);
        setIsLoading(false);
      }

      try {
        setIsLoading(!cached);
        const requestKey = user.id;
        let pending = pendingPermissionsRequests.get(requestKey);
        if (!pending) {
          pending = (async () => {
            const response = await fetcher.get<{
              data: {
                isOwner: boolean;
                isManager?: boolean;
                permissions: StaffPermissions;
              };
            }>("/api/provider/permissions");
            return {
              permissions: response.data.permissions,
              isOwner: response.data.isOwner,
              isManager: response.data.isOwner || response.data.isManager === true,
            };
          })();
          pendingPermissionsRequests.set(requestKey, pending);
        }

        const fetched = await pending;

        // Cache the permissions in memory and localStorage
        const cacheData = {
          permissions: fetched.permissions,
          isOwner: fetched.isOwner,
          isManager: fetched.isManager,
          timestamp: Date.now(),
        };
        permissionsCache.set(user.id, cacheData);

        // Also persist to localStorage
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
              userId: user.id,
              ...cacheData,
            }));
          } catch {
            // Ignore storage errors
          }
        }

        setPermissions(fetched.permissions);
        setIsOwner(fetched.isOwner);
        setIsManager(fetched.isManager);
      } catch (error) {
        console.error("Failed to load permissions:", error);
        // On error, try to use cached permissions if available
        const cached = permissionsCache.get(user.id);
        if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
          setPermissions(cached.permissions);
          setIsOwner(cached.isOwner);
          setIsManager(cached.isOwner || cached.isManager === true);
        } else {
          setPermissions(null);
          setIsOwner(false);
          setIsManager(false);
        }
      } finally {
        pendingPermissionsRequests.delete(user.id);
        setIsLoading(false);
      }
    };

    loadPermissions();
  }, [user, role, refreshTick]);

  const hasPermission = (permission: keyof StaffPermissions): boolean => {
    // If we're the owner, always allow
    if (isOwner) return true;
    
    // If permissions are loading or unavailable, use cache only; otherwise fail closed.
    // This avoids briefly exposing restricted actions to staff users.
    if (isLoading || !permissions) {
      // Check cache as fallback
      if (user) {
        const cached = permissionsCache.get(user.id);
        if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
          return cached.permissions[permission] === true || cached.isOwner;
        }
      }
      return false;
    }
    
    return permissions[permission] === true;
  };

  const hasAnyPermission = (perms: (keyof StaffPermissions)[]): boolean => {
    if (isOwner) return true;
    if (!permissions) return false;
    return perms.some(perm => permissions[perm] === true);
  };

  const hasAllPermissions = (perms: (keyof StaffPermissions)[]): boolean => {
    if (isOwner) return true;
    if (!permissions) return false;
    return perms.every(perm => permissions[perm] === true);
  };

  return {
    permissions,
    isLoading,
    isOwner,
    isManager,
    hasPermission,
    hasAnyPermission,
    hasAllPermissions,
  };
}
