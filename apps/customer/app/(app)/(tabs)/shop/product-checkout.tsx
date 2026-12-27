import { useEffect, useRef, useState, useCallback } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Pressable,
  ScrollView,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useRouter, useLocalSearchParams } from "expo-router";
import { useInAppPaystackCheckout } from "@/hooks/useInAppPaystackCheckout";
import { isCancelledPaystackUrl } from "@/lib/paystack-webview-utils";
import { parseOnlineCheckoutReturnUrl } from "@/lib/payments/onlineCheckoutReturn";
import {
  getCustomerPaystackAuthReturnUrl,
  getNativePaystackReturnUrl,
  CUSTOMER_NATIVE_PAYSTACK_PATHS,
  matchesPaystackAuthSessionReturn,
  matchesShopPaymentCallbackReturnUrl,
  SHOP_PAYMENT_CALLBACK_PATH,
} from "@/lib/payments/customerPaystackReturn";
import { waitForModalDismiss } from "@/lib/payments/waitForModalDismiss";
import { Colors, Shadows } from "@/constants/colors";
import { useResponsive } from "@/hooks/useResponsive";
import { api } from "@/lib/api-client";
import { verifyPaystackWithRetry } from "@/lib/payments/verifyPaystackWithRetry";
import { getApiErrorMessage } from "@/lib/api-error";
import { hasSupabaseAccessToken, pushLoginWithReturnTo, redirectLoginIfAuthRequired } from "@/lib/customer-auth-routing";
import {
  createProductOrderIdempotencyKey,
  isCreateOrderTransientError,
  pollProductOrderPaid,
  recoverRecentProductOrderForProvider,
  recoveredProductOrderAmountDue,
} from "@/features/shop/productOrderCheckoutHelpers";
import { useCart } from "@/features/shop/useCart";
import { emitCartUpdated } from "@/lib/cart-events";
import { markReferenceProcessing } from "@/lib/paystack-verify-guard";
import { useProductOrders } from "@/features/shop/useProductOrders";
import { useAuth } from "@/providers/AuthProvider";
import { haptic } from "@/lib/haptics";
import { trackProductCheckoutStarted, trackProductOrderPlaced } from "@/lib/analytics";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { addMoney, multiplyMoney, distanceKmBetween, formatMoney, percentOf, subtractMoney, toMinorUnits } from "@beautonomi/utils";
import { PickupStoreCard } from "@/components/shop/PickupStoreCard";
import { useTranslation } from "@beautonomi/i18n";
import { useSavedCards } from "@/hooks/useSavedCards";
import { useOwnedGiftCards } from "@/features/gift-cards/useOwnedGiftCards";
import { OwnedGiftCardPicker } from "@/features/gift-cards/OwnedGiftCardPicker";
import { usePaystackPayment } from "@/hooks/usePaystackPayment";
import { PaymentProcessingOverlay } from "@/components/payment/PaymentProcessingOverlay";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import {
  PaymentSuccessOverlay,
  type PaymentSuccessSummaryRow,
} from "@/components/payment/PaymentSuccessOverlay";

const PRIMARY = Colors.primary;

interface Address {
  id: string;
  label: string | null;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state: string | null;
  postal_code: string | null;
  is_default: boolean;
  latitude?: number | string | null;
  longitude?: number | string | null;
}

interface Location {
  id: string;
  name: string;
  address_line1: string;
  address_line2?: string | null;
  city: string;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
  phone: string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
  working_hours: Record<string, unknown>;
  is_primary?: boolean;
}

interface ShippingConfig {
  offers_delivery: boolean;
  offers_collection: boolean;
  delivery_fee: number;
  delivery_fee_type?: string | null;
  free_delivery_threshold: number | null;
  estimated_delivery_days: number;
  collection_notes?: string | null;
  delivery_notes?: string | null;
  delivery_radius_km?: number | null;
}

function summarizeCartItems(
  providerItems: Array<{ quantity: number; product?: { name?: string } | null }>,
  itemFallback: string,
): string {
  if (providerItems.length === 0) return "";
  return (
    providerItems
      .map((i) => `${i.quantity}× ${i.product?.name ?? itemFallback}`)
      .slice(0, 4)
      .join(", ") + (providerItems.length > 4 ? "…" : "")
  );
}

const contentConstraintStyle = (contentMaxWidth: number, isTablet: boolean) =>
  isTablet || Platform.OS === "web"
    ? {
        maxWidth: Math.min(600, contentMaxWidth),
        alignSelf: "center" as const,
        width: "100%" as const,
      }
    : {};

function normalizeSavedAddressList(raw: unknown): Address[] {
  if (Array.isArray(raw)) return raw as Address[];
  if (raw && typeof raw === "object") {
    const o = raw as { data?: unknown; addresses?: unknown };
    if (Array.isArray(o.data)) return o.data as Address[];
    if (Array.isArray(o.addresses)) return o.addresses as Address[];
  }
  return [];
}

/** Matches web/customer booking: check res.error, retry once on transient failure. */
async function fetchSavedAddressesWithRetry(
  loadFailedFallback: string,
): Promise<{ list: Address[]; error: string | null }> {
  let lastError: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await api.get<Address[] | { data?: Address[] } | { addresses?: Address[] }>(
      "/api/me/addresses"
    );
    if (!res.error) {
      const list = normalizeSavedAddressList(res.data);
      return { list, error: null };
    }
    const status = (res.error as { status?: number }).status;
    if (status === 401 || status === 403) {
      return { list: [], error: null };
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 450));
    } else {
      lastError = getApiErrorMessage(res.error, loadFailedFallback);
    }
  }
  return { list: [], error: lastError };
}

export default function ProductCheckoutScreen() {
  const router = useRouter();
  const { provider_id } = useLocalSearchParams<{ provider_id: string }>();
  const { contentMaxWidth, isTablet, contentPadding } = useResponsive();
  const constraintStyle = contentConstraintStyle(contentMaxWidth, isTablet);
  const cart = useCart();
  const { fetchCart } = cart;
  const orders = useProductOrders();
  const { user, refreshSession } = useAuth();
  const { t } = useTranslation();
  const errTitle = t("customer.mobile.screens.authLogin.errorTitle");
  const pc = useCallback(
    (key: string, options?: Record<string, string | number>, fallback?: string) => {
      const fullKey = `customer.mobile.screens.productCheckout.${key}`;
      return t(fullKey, {
        ...(options ?? {}),
        defaultValue: fallback ?? "",
      }) as string;
    },
    [t],
  );

  const [fulfillment, setFulfillment] = useState<"collection" | "delivery">("collection");
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [selectedLocation, setSelectedLocation] = useState<string | null>(null);
  const [shippingConfig, setShippingConfig] = useState<ShippingConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [placing, setPlacing] = useState(false);
  const placingRef = useRef(false);
  const [processingPayment, setProcessingPayment] = useState(false);
  const [processingMessage, setProcessingMessage] = useState(() =>
    pc("processingPayment", undefined, "Processing payment…"),
  );
  const [orderSuccessData, setOrderSuccessData] = useState<{
    orderNumber?: string;
    total: number;
    currency: string;
    items: string;
    status: "success" | "pending";
    subtitle?: string;
  } | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<"paystack" | "card_on_delivery">("paystack");
  const [cashEnabledOnPlatform, setCashEnabledOnPlatform] = useState(false);
  const [useWallet, setUseWallet] = useState(false);
  const [promotionCode, setPromotionCode] = useState("");
  const [giftCardCode, setGiftCardCode] = useState("");
  const [giftCardValidating, setGiftCardValidating] = useState(false);
  const [giftCardValid, setGiftCardValid] = useState<{ balance: number; currency: string } | null>(
    null,
  );
  const shopGiftCardCurrency = getTenantDefaultCurrency();
  const { cards: ownedGiftCards } = useOwnedGiftCards({
    currency: shopGiftCardCurrency,
    userId: user?.id,
    enabled: Boolean(user),
  });
  const [walletBalance, setWalletBalance] = useState(0);
  const [platformFeeConfig, setPlatformFeeConfig] = useState<{
    type: string;
    percentage: number;
    fixed: number;
    show: boolean;
  }>({ type: "percentage", percentage: 5, fixed: 0, show: true });
  const [addressesLoadError, setAddressesLoadError] = useState<string | null>(null);
  const [refetchingAddresses, setRefetchingAddresses] = useState(false);
  const [deliveryInstructions, setDeliveryInstructions] = useState("");
  const [previewDeliveryFee, setPreviewDeliveryFee] = useState<number | null>(null);
  const [deliveryPreviewBlocked, setDeliveryPreviewBlocked] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [providerTimezone] = useState("Africa/Johannesburg");
  const shopT = useCallback(
    (key: string, opts?: Record<string, string | number>) =>
      t(`customer.mobile.tabs.shop.${key}`, opts ?? {}) as string,
    [t],
  );
  const { cards: savedCards, defaultCard, refresh: refreshSavedCards } = useSavedCards(!!user);
  const { payWithSavedCard } = usePaystackPayment();
  const paystackHostedCheckout = useInAppPaystackCheckout();
  const [useNewCard, setUseNewCard] = useState(true);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  /**
   * §Customer-audit 2026-04 (C5 CRITICAL — checkout hang): `cart.groupedByProvider`
   * is recomputed from scratch every render inside `useCart`, so the derived
   * `providerCartForTracking` was a new object reference on every render.
   * The data-fetch useEffect below listed it in its dep array and called
   * `fetchCart()` which triggered `setItems` → new grouping → new reference
   * → effect re-ran → fetchCart again → infinite loop and the page stuck
   * on the loading spinner forever.
   *
   * We don't need the cart tracking snapshot to be reactive inside the
   * effect — we just read it once when firing the analytics event. Hold
   * it in a ref synced on every render and consume the ref inside the
   * effect, then drop the dependency.
   */
  const providerCartForTracking = provider_id ? cart.groupedByProvider[provider_id] : null;
  const providerCartForTrackingRef = useRef(providerCartForTracking);
  useEffect(() => {
    providerCartForTrackingRef.current = providerCartForTracking;
  }, [providerCartForTracking]);

  useEffect(() => {
    if (!cashEnabledOnPlatform && paymentMethod === "card_on_delivery") {
      setPaymentMethod("paystack");
    }
  }, [cashEnabledOnPlatform, paymentMethod]);

  useEffect(() => {
    if (savedCards.length === 0) {
      setUseNewCard(true);
      return;
    }
    if (defaultCard?.id && !selectedCardId) {
      setSelectedCardId(defaultCard.id);
      setUseNewCard(false);
    }
  }, [savedCards.length, defaultCard?.id, selectedCardId]);

  const reloadAddressesOnly = useCallback(async () => {
    if (!user) return;
    setRefetchingAddresses(true);
    setAddressesLoadError(null);
    try {
      const { list, error } = await fetchSavedAddressesWithRetry(pc("loadAddressesFailed"));
      setAddresses(list);
      setAddressesLoadError(error);
      setSelectedAddress((prev) => {
        if (prev && list.some((a) => a.id === prev)) return prev;
        const defaultAddr = list.find((a) => a.is_default);
        return defaultAddr?.id ?? list[0]?.id ?? null;
      });
    } finally {
      setRefetchingAddresses(false);
    }
  }, [user, pc]);

  useEffect(() => {
    if (!provider_id) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      setAddressesLoadError(null);
      await fetchCart();
      if (cancelled) return;

      if (user) {
        const { list, error } = await fetchSavedAddressesWithRetry(pc("loadAddressesFailed"));
        if (cancelled) return;
        setAddresses(list);
        setAddressesLoadError(error);
        setSelectedAddress((prev) => {
          if (prev && list.some((a) => a.id === prev)) return prev;
          const defaultAddr = list.find((a) => a.is_default);
          return defaultAddr?.id ?? list[0]?.id ?? null;
        });
      } else {
        setAddresses([]);
        setAddressesLoadError(null);
        setSelectedAddress(null);
      }
      if (cancelled) return;

      // Fetch provider locations (public API by provider_id)
      const locRes = await api.get<{ data?: { locations?: Location[] }; locations?: Location[] }>(
        `/api/public/provider-locations?provider_id=${provider_id}`
      );
      const locData = locRes.data;
      const locPayload = locData as { locations?: Location[]; data?: { locations?: Location[] } } | Location[] | undefined;
      const locList: Location[] = Array.isArray(locPayload)
        ? locPayload
        : (locPayload?.locations ?? locPayload?.data?.locations ?? []);
      setLocations(locList);
      if (locList.length > 0) {
        const primary = locList.find((l) => l.is_primary) ?? locList[0];
        setSelectedLocation(primary.id);
      }

      // Fetch shipping config (API returns { data: { shipping: config } })
      const shipRes = await api.get<{
        data?: { shipping?: ShippingConfig };
        shipping?: ShippingConfig;
      }>(`/api/public/products/shipping-config?provider_id=${provider_id}`);
      if (shipRes.data) {
        const raw = shipRes.data as any;
        const sc = raw?.shipping ?? raw?.data?.shipping ?? raw?.config ?? raw;
        if (
          sc &&
          typeof sc === "object" &&
          ("offers_delivery" in sc || "offers_collection" in sc)
        ) {
          setShippingConfig(sc as ShippingConfig);
          if (!sc.offers_collection && sc.offers_delivery) setFulfillment("delivery");
        }
      }

      // Track checkout started
      if (provider_id) {
        const snap = providerCartForTrackingRef.current;
        trackProductCheckoutStarted(provider_id, snap?.items.length ?? 0, snap?.subtotal ?? 0);
      }

      // Fetch platform fee config — pass provider_id so provider-specific overrides are respected
      const feeUrl = provider_id
        ? `/api/public/platform-fees?provider_id=${encodeURIComponent(provider_id)}`
        : "/api/public/platform-fees";
      const feeRes = await api.get<{
        platform_service_fee_type: string;
        platform_service_fee_percentage: number;
        platform_service_fee_fixed: number;
        show_service_fee_to_customer: boolean;
      }>(feeUrl);
      if (feeRes.data) {
        setPlatformFeeConfig({
          type: (feeRes.data as any).platform_service_fee_type ?? "fixed",
          percentage: (feeRes.data as any).platform_service_fee_percentage ?? 0,
          fixed: (feeRes.data as any).platform_service_fee_fixed ?? 0,
          show: (feeRes.data as any).show_service_fee_to_customer !== false,
        });
        setCashEnabledOnPlatform((feeRes.data as any).cash_enabled_on_platform === true);
      }

      // Fetch wallet balance (for "Use wallet" option)
      if (user) {
        try {
          const walletRes = await api.get<{ wallet: { balance: number } }>("/api/me/wallet");
          const w = (walletRes.data as any)?.wallet ?? walletRes.data;
          if (w?.balance != null) setWalletBalance(Number(w.balance) || 0);
        } catch {
          // ignore
        }
      }

      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [provider_id, user, fetchCart, pc]);

  const providerCart = provider_id ? cart.groupedByProvider[provider_id] : null;

  useEffect(() => {
    if (!user || fulfillment !== "delivery" || !selectedAddress || !provider_id) {
      setPreviewDeliveryFee(null);
      setDeliveryPreviewBlocked(false);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      void api
        .post<{ fee?: number }>("/api/me/orders/delivery-preview", {
          provider_id,
          delivery_address_id: selectedAddress,
        })
        .then((res) => {
          if (cancelled) return;
          if (res.error) {
            setPreviewDeliveryFee(null);
            setDeliveryPreviewBlocked(true);
            return;
          }
          const fee = Number((res.data as { fee?: number } | undefined)?.fee ?? 0);
          setPreviewDeliveryFee(Number.isFinite(fee) ? fee : 0);
          setDeliveryPreviewBlocked(false);
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [user, fulfillment, selectedAddress, provider_id, providerCart?.items.length]);

  // Server-calculated totals (same math as POST /api/me/orders); local math is the fallback.
  const [serverQuote, setServerQuote] = useState<{
    subtotal: number;
    promotionDiscount: number;
    taxAmount: number;
    deliveryFee: number;
    platformFee: number;
    totalAmount: number;
  } | null>(null);
  const itemsQuoteKey = (providerCart?.items ?? []).map((i) => `${i.id}:${i.quantity}`).join(",");
  useEffect(() => {
    const quotable =
      Boolean(user) &&
      Boolean(provider_id) &&
      itemsQuoteKey.length > 0 &&
      (fulfillment === "collection" || Boolean(selectedAddress));
    if (!quotable) {
      setServerQuote(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .post<{ totals?: Record<string, unknown> }>("/api/me/orders/quote", {
          provider_id,
          fulfillment_type: fulfillment,
          ...(fulfillment === "delivery" && selectedAddress
            ? { delivery_address_id: selectedAddress }
            : {}),
          ...(fulfillment === "collection" && selectedLocation
            ? { collection_location_id: selectedLocation }
            : {}),
          ...(promotionCode.trim() ? { promotion_code: promotionCode.trim() } : {}),
          online_checkout: paymentMethod === "paystack",
        })
        .then((res) => {
          if (cancelled) return;
          const q = res.error ? undefined : (res.data as { totals?: Record<string, unknown> } | undefined)?.totals;
          const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
          setServerQuote(
            q
              ? {
                  subtotal: num(q.subtotal),
                  promotionDiscount: num(q.promotionDiscount),
                  taxAmount: num(q.taxAmount),
                  deliveryFee: num(q.deliveryFee),
                  platformFee: num(q.platformFee),
                  totalAmount: num(q.totalAmount),
                }
              : null,
          );
        })
        .catch(() => {
          if (!cancelled) setServerQuote(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    user,
    provider_id,
    fulfillment,
    selectedAddress,
    selectedLocation,
    promotionCode,
    paymentMethod,
    itemsQuoteKey,
  ]);

  useEffect(() => {
    if (locations.length === 0 || fulfillment !== "collection") return;
    const addr = addresses.find((a) => a.id === selectedAddress);
    const primary = locations.find((l) => l.is_primary) ?? locations[0];
    if (!addr?.latitude || !addr?.longitude) {
      if (!selectedLocation) setSelectedLocation(primary.id);
      return;
    }
    let nearest = primary;
    let best: number | null = null;
    for (const loc of locations) {
      const d = distanceKmBetween(
        { latitude: addr.latitude, longitude: addr.longitude },
        { latitude: loc.latitude, longitude: loc.longitude },
      );
      if (d != null && (best == null || d < best)) {
        best = d;
        nearest = loc;
      }
    }
    setSelectedLocation(nearest.id);
  }, [locations, selectedAddress, addresses, fulfillment]);
  const providerItems = providerCart?.items ?? [];
  const subtotal = serverQuote?.subtotal ?? providerCart?.subtotal ?? 0;
  const promotionDiscount = serverQuote?.promotionDiscount ?? 0;
  const localTaxAmount = providerItems.reduce((s, i) => {
    const rate = parseFloat(String(i.product?.tax_rate || "0")) || 0;
    const linePrice = multiplyMoney(i.effective_price ?? i.product?.retail_price ?? 0, i.quantity);
    return addMoney(s, percentOf(linePrice, rate));
  }, 0);
  const taxAmount = serverQuote?.taxAmount ?? localTaxAmount;
  const guestDeliveryEstimate =
    fulfillment === "delivery" && shippingConfig
      ? shippingConfig.free_delivery_threshold && subtotal >= shippingConfig.free_delivery_threshold
        ? 0
        : shippingConfig.delivery_fee_type &&
            shippingConfig.delivery_fee_type !== "flat" &&
            Number(shippingConfig.delivery_fee) >= 0
          ? null
          : Number(shippingConfig.delivery_fee) || 0
      : 0;
  const deliveryFee = serverQuote
    ? serverQuote.deliveryFee
    : fulfillment === "delivery"
      ? user && previewDeliveryFee != null
        ? previewDeliveryFee
        : guestDeliveryEstimate ?? 0
      : 0;
  const deliveryFeePending =
    fulfillment === "delivery" &&
    Boolean(user) &&
    Boolean(selectedAddress) &&
    previewLoading &&
    previewDeliveryFee == null &&
    !deliveryPreviewBlocked;
  const deliveryFeeUnknown =
    !serverQuote &&
    fulfillment === "delivery" &&
    previewDeliveryFee == null &&
    guestDeliveryEstimate === null &&
    !deliveryFeePending;
  const platformFee = serverQuote
    ? serverQuote.platformFee
    : paymentMethod === "paystack"
      ? platformFeeConfig.type === "fixed"
        ? platformFeeConfig.fixed
        : percentOf(subtotal, platformFeeConfig.percentage)
      : 0;
  const total = serverQuote?.totalAmount ?? addMoney(addMoney(addMoney(subtotal, taxAmount), deliveryFee), platformFee);
  const giftCredit =
    giftCardValid && giftCardCode.trim() ? Math.min(giftCardValid.balance, total) : 0;
  const walletCredit =
    paymentMethod === "paystack" && useWallet && user
      ? Math.min(walletBalance, Math.max(0, subtractMoney(total, giftCredit)))
      : 0;
  const cardPayTotal = Math.max(0, subtractMoney(subtractMoney(total, walletCredit), giftCredit));
  const fb = getTenantDefaultCurrency();
  const fmt = (amount: number) => formatMoney(amount, fb);

  const applyGiftCard = useCallback(
    async (codeOverride?: string) => {
      const code = (codeOverride ?? giftCardCode).trim().toUpperCase();
      if (!code) return;
      setGiftCardValidating(true);
      try {
        const res = await api.get<{
          valid?: boolean;
          balance?: number;
          currency?: string;
          message?: string;
        }>(`/api/public/gift-cards/validate?code=${encodeURIComponent(code)}`);
        if (res.error) {
          setGiftCardValid(null);
          setGiftCardValidating(false);
          return;
        }
        const data = res.data;
        if (data?.valid && data.balance != null) {
          setGiftCardCode(code);
          setGiftCardValid({
            balance: Number(data.balance),
            currency: data.currency || shopGiftCardCurrency,
          });
          haptic.success();
        } else {
          setGiftCardValid(null);
        }
      } catch {
        setGiftCardValid(null);
      } finally {
        setGiftCardValidating(false);
      }
    },
    [giftCardCode, shopGiftCardCurrency],
  );

  const handlePlaceOrder = useCallback(async () => {
    if (!provider_id) return;
    if (!user) {
      Alert.alert(pc("signInToCheckoutTitle"), pc("signInToCheckoutBody"), [
        { text: pc("notNow"), style: "cancel" },
        {
          text: pc("signInCta"),
          onPress: () =>
            router.push({
              pathname: "/(auth)/login",
              params: {
                return_to: `/(app)/(tabs)/shop/product-checkout?provider_id=${encodeURIComponent(provider_id)}`,
              },
            } as any),
        },
      ]);
      return;
    }
    if (providerItems.length === 0) {
      Alert.alert(pc("cartEmptyTitle"), pc("cartEmptyBody"));
      return;
    }
    if (fulfillment === "delivery" && !selectedAddress) {
      Alert.alert(pc("addressRequiredTitle"), pc("addressRequiredBody"));
      return;
    }
    if (placingRef.current) return;
    if (fulfillment === "collection" && !selectedLocation) {
      Alert.alert(pc("locationRequiredTitle"), pc("locationRequiredBody"));
      return;
    }
    if (fulfillment === "delivery" && deliveryPreviewBlocked) {
      Alert.alert(
        pc("addressRequiredTitle"),
        pc("deliveryOutsideRadius") || shopT("delivery.outsideRadius"),
      );
      return;
    }
    if (fulfillment === "delivery" && user && selectedAddress && deliveryFeePending) {
      Alert.alert(pc("addressRequiredTitle"), pc("deliveryFeeCalculating"));
      return;
    }
    if (giftCardCode.trim() && !giftCardValid) {
      Alert.alert(
        pc("giftCardCode", undefined, "Gift card"),
        pc("giftCardApplyFirst", undefined, "Tap Apply to validate your gift card before checkout."),
      );
      return;
    }
    if (
      fulfillment === "delivery" &&
      user &&
      selectedAddress &&
      previewDeliveryFee == null &&
      !deliveryPreviewBlocked
    ) {
      Alert.alert(pc("addressRequiredTitle"), pc("deliveryFeeCalculating"));
      return;
    }

    placingRef.current = true;
    const idempotencyKey = createProductOrderIdempotencyKey();
    setPlacing(true);
    setProcessingPayment(true);
    setProcessingMessage(pc("placingOrder", undefined, "Placing your order…"));

    const checkoutReturnTo = `/(app)/(tabs)/shop/product-checkout?provider_id=${encodeURIComponent(provider_id ?? "")}`;

    try {
    await refreshSession().catch(() => {});
    const hasToken = await hasSupabaseAccessToken();
    if (!hasToken) {
      placingRef.current = false;
      setPlacing(false);
      setProcessingPayment(false);
      pushLoginWithReturnTo(checkoutReturnTo);
      return;
    }

    // 1. Create the order (payment_status = "pending" until wallet/card settles)
    const result = await orders.createOrder(
      {
        provider_id,
        fulfillment_type: fulfillment,
        delivery_address_id: fulfillment === "delivery" ? selectedAddress! : undefined,
        collection_location_id: fulfillment === "collection" ? selectedLocation! : undefined,
        ...(fulfillment === "delivery" && deliveryInstructions.trim()
          ? { delivery_instructions: deliveryInstructions.trim() }
          : {}),
        payment_method: paymentMethod,
        use_wallet: paymentMethod === "paystack" ? useWallet : false,
        ...(promotionCode.trim() ? { promotion_code: promotionCode.trim() } : {}),
        ...(giftCardValid && giftCardCode.trim()
          ? { gift_card: { code: giftCardCode.trim().toUpperCase() } }
          : {}),
      },
      { idempotencyKey },
    );

    let order = result.data;
    let paidWithWallet = result.paid_with_wallet === true;
    let amountDue = result.amount_due ?? cardPayTotal;

    if (result.error) {
      if (isCreateOrderTransientError(result.error)) {
        setProcessingMessage(
          pc("checkingOrderStatus", undefined, "Checking your order status…"),
        );
        const recovered = await recoverRecentProductOrderForProvider(provider_id);
        if (recovered) {
          const amountDueRecovered = recoveredProductOrderAmountDue({
            paymentStatus: recovered.payment_status,
            totalAmount: Number(recovered.total_amount ?? total),
            walletAmount: Number(recovered.wallet_amount ?? 0),
            giftCardAmount: Number(recovered.gift_card_amount ?? 0),
          });
          const alreadySettled = amountDueRecovered <= 0.005;
          if (alreadySettled) {
            await fetchCart().catch(() => {});
            emitCartUpdated();
            haptic.success();
            setPlacing(false);
            setProcessingPayment(false);
            setOrderSuccessData({
              orderNumber: recovered.order_number,
              total,
              currency: fb,
              items: summarizeCartItems(providerItems, pc("itemFallback")),
              status: "success",
              subtitle: pc("orderPlacedWalletBody", {
                orderNumber: String(recovered.order_number ?? ""),
              }),
            });
            return;
          }
          order = recovered;
          paidWithWallet = false;
          amountDue = amountDueRecovered;
        } else {
          placingRef.current = false;
          setPlacing(false);
          setProcessingPayment(false);
          Alert.alert(
            pc("orderStatusUnknownTitle", undefined, "Still confirming your order"),
            pc(
              "orderStatusUnknownBody",
              undefined,
              "We could not confirm whether your order went through. Check My Orders before trying again.",
            ),
            [
              {
                text: pc("viewOrdersCta"),
                onPress: () => router.replace("/(app)/product-orders" as any),
              },
            ],
          );
          return;
        }
      } else {
        placingRef.current = false;
        setPlacing(false);
        setProcessingPayment(false);
        if (await redirectLoginIfAuthRequired(checkoutReturnTo, result.error)) {
          return;
        }
        Alert.alert(pc("orderFailedTitle"), result.error.message || pc("orderFailedBody"));
        return;
      }
    }

    const customerEmail = user?.email;

    if (order) {
      trackProductOrderPlaced(order.id, order.order_number, total, paymentMethod, fulfillment);
    }

    const itemsSummary = summarizeCartItems(providerItems, pc("itemFallback"));

    // Paid fully with wallet (or nothing left to collect) – no Paystack
    if (paidWithWallet || amountDue <= 0.005) {
      await fetchCart().catch(() => {});
      emitCartUpdated();
      haptic.success();
      setPlacing(false);
      setProcessingPayment(false);
      setOrderSuccessData({
        orderNumber: order?.order_number,
        total,
        currency: fb,
        items: itemsSummary,
        status: "success",
        subtitle: pc("orderPlacedWalletBody", { orderNumber: String(order?.order_number ?? "") }),
      });
      return;
    }

    // For card_on_delivery, no online payment needed
    if (paymentMethod === "card_on_delivery") {
      setPlacing(false);
      setProcessingPayment(false);
      await fetchCart().catch(() => {});
      emitCartUpdated();
      setOrderSuccessData({
        orderNumber: order?.order_number,
        total,
        currency: fb,
        items: itemsSummary,
        status: "success",
        subtitle: pc("orderPlacedCardOnDeliveryBody", {
          orderNumber: String(order?.order_number ?? ""),
        }),
      });
      return;
    }

    if (!order) {
      setPlacing(false);
      setProcessingPayment(false);
      Alert.alert(errTitle, pc("orderConfirmFailedBody"));
      return;
    }
    if (!customerEmail) {
      setPlacing(false);
      setProcessingPayment(false);
      await fetchCart().catch(() => {});
      emitCartUpdated();
      setOrderSuccessData({
        orderNumber: order.order_number,
        total,
        currency: fb,
        items: itemsSummary,
        status: "pending",
        subtitle: pc(
          "orderCreatedPayPendingBody",
          { orderNumber: String(order.order_number) },
          `Order #${order.order_number} was created. Add an email to your account, then complete payment from My Orders.`,
        ),
      });
      return;
    }

    if (
      paymentMethod === "paystack" &&
      !useNewCard &&
      selectedCardId &&
      savedCards.some((c) => c.id === selectedCardId) &&
      amountDue > 0.005
    ) {
      setProcessingMessage(pc("processingPayment", undefined, "Processing payment…"));
      const cardCharge = await payWithSavedCard({
        payment_method_id: selectedCardId,
        amount: amountDue,
        email: customerEmail,
        metadata: {
          product_order_id: order.id,
          type: "product_order",
        },
      });
      void refreshSavedCards();
      if (cardCharge.success) {
        const paidAfterCard = await pollProductOrderPaid(orders.fetchOrderDetail, order.id);
        await fetchCart();
        emitCartUpdated();
        setPlacing(false);
        setProcessingPayment(false);
        if (paidAfterCard) {
          haptic.success();
          setOrderSuccessData({
            orderNumber: order.order_number,
            total,
            currency: fb,
            items: itemsSummary,
            status: "success",
            subtitle: pc("paymentSuccessConfirmedBody", { orderNumber: String(order.order_number) }),
          });
        } else {
          setOrderSuccessData({
            orderNumber: order.order_number,
            total,
            currency: fb,
            items: itemsSummary,
            status: "pending",
            subtitle: pc(
              "orderCreatedPayPendingBody",
              { orderNumber: String(order.order_number) },
              `Order #${order.order_number} was created. Complete payment from My Orders if it does not confirm shortly.`,
            ),
          });
        }
        return;
      }
      if (cardCharge.requires3ds) {
        setProcessingMessage(
          pc("openingPaymentPage", undefined, "Opening payment page…"),
        );
        // Fall through to hosted Paystack for 3DS / OTP.
      } else {
        setProcessingMessage(pc("confirmingPayment", undefined, "Confirming your payment…"));
        const paidAfterCard = await pollProductOrderPaid(orders.fetchOrderDetail, order.id);
        if (paidAfterCard) {
          await fetchCart();
          emitCartUpdated();
          haptic.success();
          setPlacing(false);
          setProcessingPayment(false);
          setOrderSuccessData({
            orderNumber: order.order_number,
            total,
            currency: fb,
            items: itemsSummary,
            status: "success",
            subtitle: pc("paymentSuccessConfirmedBody", { orderNumber: String(order.order_number) }),
          });
          return;
        }
        // Order exists — soft-pending, never imply checkout failed after create.
        await fetchCart().catch(() => {});
        emitCartUpdated();
        setPlacing(false);
        setProcessingPayment(false);
        setOrderSuccessData({
          orderNumber: order.order_number,
          total,
          currency: fb,
          items: itemsSummary,
          status: "pending",
          subtitle: pc(
            "orderCreatedPayPendingBody",
            { orderNumber: String(order.order_number) },
            `Order #${order.order_number} was created. Complete payment from My Orders if it does not confirm shortly.`,
          ),
        });
        return;
      }
    }

    // 2. Initialize Paystack payment for remaining amount (amount in kobo/cents)
    const paystackReturnPath =
      Platform.OS === "web" ? undefined : getNativePaystackReturnUrl(CUSTOMER_NATIVE_PAYSTACK_PATHS.shop);
    const paystackCallbackUrl = getCustomerPaystackAuthReturnUrl(SHOP_PAYMENT_CALLBACK_PATH);
    const paystackRes = await api.post<{ authorization_url: string; reference: string }>(
      "/api/paystack/initialize",
      {
        email: customerEmail,
        amount: toMinorUnits(amountDue, fb),
        callback_url: paystackCallbackUrl,
        metadata: {
          product_order_id: order.id,
          order_number: order.order_number,
          type: "product_order",
          mobile_app: "customer",
        },
      },
      { timeout: 120_000 },
    );

    setPlacing(false);

    if (paystackRes.error || !paystackRes.data?.authorization_url) {
      setProcessingPayment(false);
      Alert.alert(
        pc("orderCreatedPayFailedTitle"),
        pc("orderCreatedPayFailedBody", { orderNumber: String(order.order_number) }),
        [
          {
            text: pc("viewOrderCta", undefined, "View order"),
            onPress: () =>
              router.replace({
                pathname: "/(app)/product-order-detail",
                params: { id: order.id },
              } as never),
          },
        ]
      );
      return;
    }

    // 3. In-app Paystack auth session; returnUrl prefix matches server HTTPS callback path.
    const url = paystackRes.data.authorization_url;
    setProcessingMessage(pc("openingPaymentPage", undefined, "Opening payment page…"));
    if (Platform.OS === "web") {
      setProcessingPayment(false);
      window.location.assign(url);
      return;
    } else {
      if (!paystackReturnPath) {
        setProcessingPayment(false);
        Alert.alert(
          pc("orderCreatedPayFailedTitle"),
          pc("orderCreatedPayFailedBody", { orderNumber: String(order.order_number) }),
          [
            {
              text: pc("viewOrderCta", undefined, "View order"),
              onPress: () =>
                router.replace({
                  pathname: "/(app)/product-order-detail",
                  params: { id: order.id },
                } as never),
            },
          ],
        );
        return;
      }
      // Important: close the blocking overlay before opening Paystack WebView.
      // Two RN modals competing can leave users stuck on "opening payment page".
      setProcessingPayment(false);
      await waitForModalDismiss();
      const reference = paystackRes.data.reference;
      if (reference) {
        markReferenceProcessing(reference);
      }
      const pr = await paystackHostedCheckout.waitForCheckout(url, {
        title: pc("securePaymentTitle", undefined, "Secure payment"),
        returnUrl: paystackReturnPath,
        matchSuccess: (u) =>
          (matchesPaystackAuthSessionReturn(u, paystackReturnPath) ||
            matchesShopPaymentCallbackReturnUrl(u)) &&
          !isCancelledPaystackUrl(u),
        matchCancel: (u) => isCancelledPaystackUrl(u),
      });

      if (pr.outcome === "start_failed") {
        Alert.alert(
          pc("paymentUnavailableTitle", undefined, "Payment unavailable"),
          pc(
            "paymentBrowserFailed",
            undefined,
            "We couldn't open the secure payment window. Please try again.",
          ),
        );
        return;
      }

      if (pr.outcome === "cancel") {
        setProcessingPayment(false);
        if (paystackRes.data.reference) {
          void verifyPaystackWithRetry(paystackRes.data.reference, {
            redirectStatus: "cancelled",
            maxAttempts: 1,
          });
        }
        Alert.alert(
          pc("paymentCancelledTitle", undefined, "Payment cancelled"),
          pc(
            "paymentCancelledOrderBody",
            { orderNumber: String(order.order_number) },
            `No card charge was completed. Order #${order.order_number} is still pending — complete payment from My Orders. Any wallet amount applied stays on the order until you pay or the checkout expires.`,
          ),
          [
            {
              text: pc("viewOrderCta", undefined, "View order"),
              onPress: () =>
                router.replace({
                  pathname: "/(app)/product-order-detail",
                  params: { id: order.id },
                } as never),
            },
            { text: pc("notNow", undefined, "Not now"), style: "cancel" },
          ],
        );
        return;
      }

      setProcessingPayment(true);
      setProcessingMessage(pc("confirmingPayment", undefined, "Confirming your payment…"));
      let resolvedReference = paystackRes.data.reference;
      let checkoutSessionId: string | null = null;
      let checkoutTransactionId: string | null = null;
      if (pr.outcome === "success" && pr.url) {
        if (isCancelledPaystackUrl(pr.url)) {
          setProcessingPayment(false);
          const cancelRef = parseOnlineCheckoutReturnUrl(pr.url).reference || paystackRes.data.reference;
          if (cancelRef) {
            void verifyPaystackWithRetry(cancelRef, { redirectStatus: "cancelled", maxAttempts: 1 });
          }
          Alert.alert(
            pc("paymentCancelledTitle", undefined, "Payment cancelled"),
            pc(
              "paymentCancelledOrderBody",
              { orderNumber: String(order.order_number) },
              `No card charge was completed. Order #${order.order_number} is still pending — complete payment from My Orders.`,
            ),
            [
              {
                text: pc("viewOrderCta", undefined, "View order"),
                onPress: () =>
                  router.replace({
                    pathname: "/(app)/product-order-detail",
                    params: { id: order.id },
                  } as never),
              },
              { text: pc("notNow", undefined, "Not now"), style: "cancel" },
            ],
          );
          return;
        }
        const parsed = parseOnlineCheckoutReturnUrl(pr.url);
        if (parsed.status === "failed" || parsed.status === "cancelled") {
          setProcessingPayment(false);
          const failRef = parsed.reference || paystackRes.data.reference;
          if (failRef) {
            void verifyPaystackWithRetry(failRef, {
              redirectStatus: parsed.status,
              maxAttempts: 1,
            });
          }
          Alert.alert(
            pc("paymentCancelledTitle", undefined, "Payment cancelled"),
            pc(
              "paymentCancelledOrderBody",
              { orderNumber: String(order.order_number) },
              `No card charge was completed. Order #${order.order_number} is still pending — complete payment from My Orders.`,
            ),
            [
              {
                text: pc("viewOrderCta", undefined, "View order"),
                onPress: () =>
                  router.replace({
                    pathname: "/(app)/product-order-detail",
                    params: { id: order.id },
                  } as never),
              },
              { text: pc("notNow", undefined, "Not now"), style: "cancel" },
            ],
          );
          return;
        }
        if (parsed.reference) resolvedReference = parsed.reference;
        checkoutSessionId = parsed.sessionId;
        checkoutTransactionId = parsed.transactionId;
      }
      if (resolvedReference) {
        await verifyPaystackWithRetry(resolvedReference, {
          sessionId: checkoutSessionId,
          transactionId: checkoutTransactionId,
        });
      }

      let paid = false;
      paid = await pollProductOrderPaid(orders.fetchOrderDetail, order.id);

      setProcessingPayment(false);
      if (paid) {
        await fetchCart();
        emitCartUpdated();
        haptic.success();
        setOrderSuccessData({
          orderNumber: order.order_number,
          total,
          currency: fb,
          items: itemsSummary,
          status: "success",
          subtitle: pc("paymentSuccessConfirmedBody", { orderNumber: String(order.order_number) }),
        });
      } else {
        await fetchCart().catch(() => {});
        emitCartUpdated();
        setOrderSuccessData({
          orderNumber: order.order_number,
          total,
          currency: fb,
          items: itemsSummary,
          status: "pending",
          subtitle: pc("paymentPendingCheckoutBody"),
        });
      }
    }
    } finally {
      placingRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- orders/paymentMethod from context
  }, [
    provider_id,
    fulfillment,
    selectedAddress,
    selectedLocation,
    providerItems,
    orders.createOrder,
    orders.fetchOrderDetail,
    router,
    user,
    total,
    useWallet,
    useNewCard,
    selectedCardId,
    savedCards,
    payWithSavedCard,
    refreshSavedCards,
    refreshSession,
    fetchCart,
    pc,
    errTitle,
    t,
    paymentMethod,
    fb,
    paystackHostedCheckout,
    promotionCode,
    giftCardCode,
  ]);

  if (loading) {
    return (
      <SafeAreaView
        style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#fff" }}
      >
        <ActivityIndicator size="large" color={PRIMARY} />
      </SafeAreaView>
    );
  }

  if (!provider_id) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: "#F9FAFB" }} edges={["top"]}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: contentPadding,
            paddingVertical: 14,
            backgroundColor: "#fff",
            borderBottomWidth: 1,
            borderBottomColor: "#F3F4F6",
          }}
        >
          <TouchableOpacity onPress={() => router.back()} style={{ marginEnd: 12 }}>
            <DirectionalIcon name="arrow-back" size={24} color="#111827" />
          </TouchableOpacity>
          <Text style={{ flex: 1, fontSize: 20, fontWeight: "700", color: "#111827" }}>
            {pc("title")}
          </Text>
        </View>
        <View
          style={{
            flex: 1,
            padding: contentPadding,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 16, color: "#6B7280", textAlign: "center" }}>
            {pc("missingSellerBody")}
          </Text>
          <TouchableOpacity
            onPress={() => router.replace("/(app)/(tabs)/cart" as any)}
            style={{
              marginTop: 20,
              paddingVertical: 12,
              paddingHorizontal: 24,
              backgroundColor: PRIMARY,
              borderRadius: 12,
            }}
          >
            <Text style={{ color: "#fff", fontWeight: "700" }}>{pc("goToCartCta")}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (!providerCart?.items?.length && !orderSuccessData && !processingPayment) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: "#F9FAFB" }} edges={["top"]}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: contentPadding,
            paddingVertical: 14,
            backgroundColor: "#fff",
            borderBottomWidth: 1,
            borderBottomColor: "#F3F4F6",
          }}
        >
          <TouchableOpacity onPress={() => router.back()} style={{ marginEnd: 12 }}>
            <DirectionalIcon name="arrow-back" size={24} color="#111827" />
          </TouchableOpacity>
          <Text style={{ flex: 1, fontSize: 20, fontWeight: "700", color: "#111827" }}>
            {pc("title")}
          </Text>
        </View>
        <View
          style={{
            flex: 1,
            padding: contentPadding,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Ionicons name="cart-outline" size={56} color="#D1D5DB" />
          <Text style={{ fontSize: 18, fontWeight: "700", color: "#111827", marginTop: 16 }}>
            {pc("noItemsTitle")}
          </Text>
          <Text style={{ fontSize: 14, color: "#6B7280", marginTop: 8, textAlign: "center" }}>
            {pc("noItemsBody")}
          </Text>
          <TouchableOpacity
            onPress={() => router.replace("/(app)/(tabs)/cart" as any)}
            style={{
              marginTop: 24,
              paddingVertical: 14,
              paddingHorizontal: 28,
              backgroundColor: PRIMARY,
              borderRadius: 12,
            }}
          >
            <Text style={{ color: "#fff", fontWeight: "700" }}>{pc("viewCartCta")}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <>
      <SafeAreaView style={{ flex: 1, backgroundColor: "#F9FAFB" }} edges={["top"]}>
        <PaymentProcessingOverlay visible={processingPayment} message={processingMessage} />
        <PaymentSuccessOverlay
          visible={orderSuccessData !== null}
          title={
            orderSuccessData?.status === "pending"
              ? pc("paymentPendingTitle")
              : pc("orderPlacedTitle")
          }
          subtitle={orderSuccessData?.subtitle}
          status={orderSuccessData?.status === "pending" ? "pending" : "success"}
          summaryRows={(() => {
            if (!orderSuccessData) return undefined;
            const rows: PaymentSuccessSummaryRow[] = [
              {
                icon: "receipt-outline",
                label: pc("orderNumberLabel", undefined, "Order number"),
                value: orderSuccessData.orderNumber ?? "—",
              },
            ];
            if (orderSuccessData.items) {
              rows.push({
                icon: "bag-outline",
                label: pc("itemsLabel", undefined, "Items"),
                value: orderSuccessData.items,
              });
            }
            return rows;
          })()}
          amountPaid={orderSuccessData?.total}
          currency={orderSuccessData?.currency}
          footerHint={pc(
            "orderSuccessFooterHint",
            undefined,
            "Tap continue to view your orders.",
          )}
          onDismiss={() => {
            setOrderSuccessData(null);
            router.replace("/(app)/product-orders" as any);
          }}
        />
        {/* Header */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: contentPadding,
            paddingVertical: 14,
            backgroundColor: "#fff",
            borderBottomWidth: 1,
            borderBottomColor: "#F3F4F6",
          }}
        >
          <TouchableOpacity onPress={() => router.back()} style={{ marginEnd: 12 }}>
            <DirectionalIcon name="arrow-back" size={24} color="#111827" />
          </TouchableOpacity>
          <Text style={{ flex: 1, fontSize: 20, fontWeight: "700", color: "#111827" }}>
            {pc("title")}
          </Text>
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: contentPadding,
            paddingBottom: 120,
            ...constraintStyle,
          }}
        >
          {!user ? (
            <View
              style={{
                backgroundColor: "#EFF6FF",
                borderRadius: 14,
                padding: contentPadding,
                marginBottom: 12,
                borderWidth: 1,
                borderColor: "#BFDBFE",
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: "700", color: "#1E40AF" }}>
                {pc("signInBannerTitle")}
              </Text>
              <Text style={{ fontSize: 13, color: "#1E3A8A", marginTop: 6, lineHeight: 18 }}>
                {pc("signInBannerBody")}
              </Text>
              <TouchableOpacity
                onPress={() =>
                  router.push({
                    pathname: "/(auth)/login",
                    params: {
                      return_to: `/(app)/(tabs)/shop/product-checkout?provider_id=${encodeURIComponent(provider_id)}`,
                    },
                  } as any)
                }
                style={{
                  alignSelf: "flex-start",
                  marginTop: 12,
                  paddingVertical: 10,
                  paddingHorizontal: 18,
                  backgroundColor: PRIMARY,
                  borderRadius: 10,
                }}
              >
                <Text style={{ color: "#fff", fontWeight: "700" }}>{pc("signInCta")}</Text>
              </TouchableOpacity>
            </View>
          ) : null}
          {/* Fulfillment type */}
          {(() => {
            const sc = shippingConfig;
            const pickupOnly = sc ? sc.offers_collection && !sc.offers_delivery : false;
            const deliveryOnly = sc ? !sc.offers_collection && sc.offers_delivery : false;
            const bothAvailable = sc ? sc.offers_collection && sc.offers_delivery : !sc;

            if (pickupOnly) {
              return (
                <View
                  style={{
                    backgroundColor: "#FFF7ED",
                    marginBottom: 12,
                    borderWidth: 1,
                    borderColor: "#FED7AA",
                    borderRadius: 14,
                    padding: contentPadding,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
                    <View
                      style={{
                        width: 40,
                        height: 40,
                        borderRadius: 20,
                        backgroundColor: "#FFEDD5",
                        alignItems: "center",
                        justifyContent: "center",
                        marginEnd: 12,
                      }}
                    >
                      <Ionicons name="storefront" size={22} color="#C2410C" />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 16, fontWeight: "700", color: "#C2410C" }}>
                        {pc("pickupOnlyTitle")}
                      </Text>
                      <Text style={{ fontSize: 13, color: "#92400E", marginTop: 2 }}>
                        {pc("pickupOnlyBody")}
                      </Text>
                    </View>
                  </View>
                  {sc?.collection_notes ? (
                    <View
                      style={{
                        backgroundColor: "#FFEDD5",
                        borderRadius: 10,
                        padding: 10,
                        marginTop: 4,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: "#7C2D12", lineHeight: 18 }}>
                        {sc.collection_notes}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            }

            if (deliveryOnly) {
              return (
                <View
                  style={{
                    backgroundColor: "#EFF6FF",
                    marginBottom: 12,
                    borderWidth: 1,
                    borderColor: "#BFDBFE",
                    borderRadius: 14,
                    padding: contentPadding,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <View
                      style={{
                        width: 40,
                        height: 40,
                        borderRadius: 20,
                        backgroundColor: "#DBEAFE",
                        alignItems: "center",
                        justifyContent: "center",
                        marginEnd: 12,
                      }}
                    >
                      <Ionicons name="bicycle" size={22} color="#1D4ED8" />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 16, fontWeight: "700", color: "#1D4ED8" }}>
                        {pc("deliveryOnlyTitle")}
                      </Text>
                      <Text style={{ fontSize: 13, color: "#1E40AF", marginTop: 2 }}>
                        {deliveryFee === 0
                          ? pc("freeDeliveryToAddress")
                          : pc("deliveryFeeAmount", { amount: fmt(deliveryFee) })}
                      </Text>
                    </View>
                  </View>
                  {sc?.delivery_notes ? (
                    <View
                      style={{
                        backgroundColor: "#DBEAFE",
                        borderRadius: 10,
                        padding: 10,
                        marginTop: 8,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: "#1E3A8A", lineHeight: 18 }}>
                        {sc.delivery_notes}
                      </Text>
                    </View>
                  ) : null}
                  {sc && sc.estimated_delivery_days != null && sc.estimated_delivery_days > 0 && (
                    <View style={{ flexDirection: "row", alignItems: "center", marginTop: 8 }}>
                      <Ionicons
                        name="time-outline"
                        size={14}
                        color="#6B7280"
                        style={{ marginEnd: 6 }}
                      />
                      <Text style={{ fontSize: 13, color: "#6B7280" }}>
                        {pc("estimatedDelivery", { count: sc.estimated_delivery_days })}
                      </Text>
                    </View>
                  )}
                </View>
              );
            }

            return (
              <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
                <Text
                  style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}
                >
                  {pc("fulfillmentQuestion")}
                </Text>
                <View style={{ flexDirection: "row" }}>
                  {(bothAvailable || sc?.offers_collection !== false) && (
                    <TouchableOpacity
                      onPress={() => setFulfillment("collection")}
                      style={{
                        flex: 1,
                        padding: contentPadding,
                        borderRadius: 14,
                        borderWidth: 2,
                        borderColor: fulfillment === "collection" ? PRIMARY : "#E5E7EB",
                        backgroundColor:
                          fulfillment === "collection" ? "rgba(255,0,119,0.04)" : "#fff",
                        alignItems: "center",
                        marginEnd: sc?.offers_delivery ? 12 : 0,
                      }}
                    >
                      <Ionicons
                        name="storefront-outline"
                        size={28}
                        color={fulfillment === "collection" ? PRIMARY : "#9CA3AF"}
                      />
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: "600",
                          color: fulfillment === "collection" ? PRIMARY : "#374151",
                          marginTop: 8,
                        }}
                      >
                        {pc("collection")}
                      </Text>
                      <Text style={{ fontSize: 11, color: "#9CA3AF", marginTop: 4 }}>
                        {pc("collectionHint")}
                      </Text>
                    </TouchableOpacity>
                  )}
                  {sc?.offers_delivery && (
                    <TouchableOpacity
                      onPress={() => setFulfillment("delivery")}
                      style={{
                        flex: 1,
                        padding: contentPadding,
                        borderRadius: 14,
                        borderWidth: 2,
                        borderColor: fulfillment === "delivery" ? PRIMARY : "#E5E7EB",
                        backgroundColor:
                          fulfillment === "delivery" ? "rgba(255,0,119,0.04)" : "#fff",
                        alignItems: "center",
                      }}
                    >
                      <Ionicons
                        name="bicycle-outline"
                        size={28}
                        color={fulfillment === "delivery" ? PRIMARY : "#9CA3AF"}
                      />
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: "600",
                          color: fulfillment === "delivery" ? PRIMARY : "#374151",
                          marginTop: 8,
                        }}
                      >
                        {pc("delivery")}
                      </Text>
                      <Text style={{ fontSize: 11, color: "#9CA3AF", marginTop: 4 }}>
                        {deliveryFee === 0 ? pc("free") : fmt(deliveryFee)}
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            );
          })()}

          {/* Collection location */}
          {fulfillment === "collection" && locations.length === 0 && (
            <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
              <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
                {pc("collectionPoint")}
              </Text>
              <View style={{ backgroundColor: "#FEF3C7", borderRadius: 10, padding: 14 }}>
                <Text style={{ fontSize: 13, color: "#92400E", lineHeight: 18 }}>
                  {pc("noCollectionLocations")}
                </Text>
              </View>
            </View>
          )}
          {fulfillment === "collection" && locations.length > 0 && (
            <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
              <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
                {pc("collectionPoint")}
              </Text>
              {shippingConfig?.collection_notes &&
              !(shippingConfig.offers_collection && !shippingConfig.offers_delivery) ? (
                <View
                  style={{
                    backgroundColor: "#FFF7ED",
                    borderRadius: 10,
                    padding: 10,
                    marginBottom: 12,
                    flexDirection: "row",
                    alignItems: "flex-start",
                  }}
                >
                  <Ionicons
                    name="information-circle-outline"
                    size={16}
                    color="#C2410C"
                    style={{ marginEnd: 6, marginTop: 1 }}
                  />
                  <Text style={{ flex: 1, fontSize: 13, color: "#92400E", lineHeight: 18 }}>
                    {shippingConfig.collection_notes}
                  </Text>
                </View>
              ) : null}
              {locations.map((loc) => (
                <PickupStoreCard
                  key={loc.id}
                  location={loc}
                  timezone={providerTimezone}
                  collectionNotes={
                    shippingConfig?.offers_collection && !shippingConfig?.offers_delivery
                      ? shippingConfig.collection_notes
                      : shippingConfig?.collection_notes
                  }
                  variant="full"
                  selected={selectedLocation === loc.id}
                  onPress={() => setSelectedLocation(loc.id)}
                  showPhone
                  showMap={selectedLocation === loc.id}
                />
              ))}
            </View>
          )}

          {/* Delivery address */}
          {fulfillment === "delivery" && (
            <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
              <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
                {pc("deliveryAddress")}
              </Text>
              {user && addressesLoadError ? (
                <View
                  style={{
                    padding: 12,
                    borderRadius: 12,
                    backgroundColor: "#FEF2F2",
                    borderWidth: 1,
                    borderColor: "#FECACA",
                    marginBottom: 8,
                  }}
                >
                  <Text style={{ fontSize: 14, color: "#991B1B", marginBottom: 10 }}>
                    {addressesLoadError}
                  </Text>
                  <TouchableOpacity
                    onPress={() => void reloadAddressesOnly()}
                    disabled={refetchingAddresses}
                    style={{ alignSelf: "flex-start", opacity: refetchingAddresses ? 0.6 : 1 }}
                  >
                    {refetchingAddresses ? (
                      <ActivityIndicator size="small" color={PRIMARY} />
                    ) : (
                      <Text style={{ fontSize: 14, fontWeight: "600", color: PRIMARY }}>
                        {pc("tryAgain")}
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              ) : null}
              {!addressesLoadError && addresses.length === 0 ? (
                <View style={{ alignItems: "center", padding: contentPadding }}>
                  <Text
                    style={{
                      fontSize: 14,
                      color: "#6B7280",
                      marginBottom: 12,
                      textAlign: "center",
                    }}
                  >
                    {user ? pc("noAddressesSaved") : pc("signInToAddAddress")}
                  </Text>
                  {user ? (
                    <TouchableOpacity
                      onPress={() => router.push("/(app)/account-settings/addresses" as any)}
                      style={{
                        paddingHorizontal: contentPadding,
                        paddingVertical: 10,
                        borderRadius: 10,
                        backgroundColor: PRIMARY,
                      }}
                    >
                      <Text style={{ color: "#fff", fontWeight: "600" }}>{pc("addAddress")}</Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      onPress={() =>
                        router.push({
                          pathname: "/(auth)/login",
                          params: {
                            return_to: `/(app)/(tabs)/shop/product-checkout?provider_id=${encodeURIComponent(provider_id)}`,
                          },
                        } as any)
                      }
                      style={{
                        paddingHorizontal: contentPadding,
                        paddingVertical: 10,
                        borderRadius: 10,
                        backgroundColor: PRIMARY,
                      }}
                    >
                      <Text style={{ color: "#fff", fontWeight: "600" }}>{pc("signInCta")}</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ) : null}
              {!addressesLoadError && addresses.length > 0
                ? addresses.map((addr) => (
                    <TouchableOpacity
                      key={addr.id}
                      onPress={() => setSelectedAddress(addr.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        padding: 14,
                        borderRadius: 12,
                        borderWidth: 1.5,
                        borderColor: selectedAddress === addr.id ? PRIMARY : "#E5E7EB",
                        marginBottom: 8,
                        backgroundColor:
                          selectedAddress === addr.id ? "rgba(255,0,119,0.04)" : "#fff",
                      }}
                    >
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 11,
                          borderWidth: 2,
                          borderColor: selectedAddress === addr.id ? PRIMARY : "#D1D5DB",
                          alignItems: "center",
                          justifyContent: "center",
                          marginEnd: 12,
                        }}
                      >
                        {selectedAddress === addr.id && (
                          <View
                            style={{
                              width: 12,
                              height: 12,
                              borderRadius: 6,
                              backgroundColor: PRIMARY,
                            }}
                          />
                        )}
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontSize: 14, fontWeight: "600", color: "#111827" }}>
                          {addr.label ?? pc("addressFallback")}
                        </Text>
                        <Text style={{ fontSize: 12, color: "#6B7280", marginTop: 2 }}>
                          {addr.address_line1}, {addr.city}
                          {addr.postal_code ? `, ${addr.postal_code}` : ""}
                        </Text>
                      </View>
                    </TouchableOpacity>
                  ))
                : null}
            </View>
          )}

          {fulfillment === "delivery" && shippingConfig ? (
            <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
              {shippingConfig.delivery_notes ? (
                <View style={{ backgroundColor: "#EFF6FF", borderRadius: 10, padding: 10, marginBottom: 12 }}>
                  <Text style={{ fontSize: 13, color: "#1E3A8A", lineHeight: 18 }}>{shippingConfig.delivery_notes}</Text>
                </View>
              ) : null}
              {shippingConfig.estimated_delivery_days != null && shippingConfig.estimated_delivery_days > 0 ? (
                <Text style={{ fontSize: 13, color: "#6B7280", marginBottom: 12 }}>
                  {pc("estimatedDelivery", { count: shippingConfig.estimated_delivery_days })}
                </Text>
              ) : null}
              <Text style={{ fontSize: 14, fontWeight: "600", color: "#111827", marginBottom: 8 }}>
                {pc("deliveryInstructionsLabel")}
              </Text>
              <TextInput
                value={deliveryInstructions}
                onChangeText={setDeliveryInstructions}
                placeholder={pc("deliveryInstructionsLabel")}
                multiline
                maxLength={500}
                style={{
                  borderWidth: 1,
                  borderColor: "#E5E7EB",
                  borderRadius: 12,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  fontSize: 14,
                  color: "#111827",
                  minHeight: 88,
                  textAlignVertical: "top",
                }}
              />
            </View>
          ) : null}

          <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
            <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
              {pc("promoGiftCard")}
            </Text>
            <TextInput
              value={promotionCode}
              onChangeText={setPromotionCode}
              autoCapitalize="characters"
              placeholder={pc("promotionCodePlaceholder")}
              style={{
                borderWidth: 1,
                borderColor: "#E5E7EB",
                borderRadius: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
                fontSize: 14,
                color: "#111827",
                marginBottom: 8,
              }}
            />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <TextInput
                value={giftCardCode}
                onChangeText={(v) => {
                  setGiftCardCode(v);
                  setGiftCardValid(null);
                }}
                autoCapitalize="characters"
                placeholder={pc("giftCardCodePlaceholder")}
                style={{
                  flex: 1,
                  borderWidth: 1,
                  borderColor: "#E5E7EB",
                  borderRadius: 12,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  fontSize: 14,
                  color: "#111827",
                }}
              />
              <TouchableOpacity
                onPress={() => void applyGiftCard()}
                disabled={!giftCardCode.trim() || giftCardValidating}
                style={{
                  backgroundColor:
                    giftCardCode.trim() && !giftCardValidating ? Colors.primary : "#E5E7EB",
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                  borderRadius: 12,
                }}
              >
                {giftCardValidating ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={{ color: "#fff", fontWeight: "600" }}>{t("checkout.apply")}</Text>
                )}
              </TouchableOpacity>
            </View>
            {giftCardValid ? (
              <Text style={{ fontSize: 12, color: "#059669", marginTop: 8 }}>
                {t("checkout.giftCardApplied", {
                  currency: giftCardValid.currency,
                  amount: Math.min(giftCardValid.balance, total).toFixed(2),
                })}
              </Text>
            ) : null}
            {user && !giftCardValid ? (
              <OwnedGiftCardPicker
                cards={ownedGiftCards}
                disabled={giftCardValidating}
                formatCurrency={(amount, currency) => formatMoney(amount, currency || fb)}
                onSelect={(code) => {
                  setGiftCardCode(code);
                  void applyGiftCard(code);
                }}
              />
            ) : null}
          </View>

          {/* Payment method */}
          <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
            <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
              {pc("paymentMethod")}
            </Text>
            <View>
              <TouchableOpacity
                onPress={() => setPaymentMethod("paystack")}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 14,
                  borderRadius: 12,
                  borderWidth: 1.5,
                  borderColor: paymentMethod === "paystack" ? PRIMARY : "#E5E7EB",
                  backgroundColor: paymentMethod === "paystack" ? "rgba(255,0,119,0.04)" : "#fff",
                  marginBottom: 8,
                }}
              >
                <Ionicons
                  name="card-outline"
                  size={22}
                  color={paymentMethod === "paystack" ? PRIMARY : "#9CA3AF"}
                />
                <View style={{ flex: 1, marginStart: 12 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: "600",
                      color: paymentMethod === "paystack" ? PRIMARY : "#374151",
                    }}
                  >
                    {pc("payOnline")}
                  </Text>
                  <Text style={{ fontSize: 11, color: "#9CA3AF", marginTop: 2 }}>
                    {pc("payOnlineHint")}
                  </Text>
                </View>
                <View
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 10,
                    borderWidth: 2,
                    borderColor: paymentMethod === "paystack" ? PRIMARY : "#D1D5DB",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {paymentMethod === "paystack" && (
                    <View
                      style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: PRIMARY }}
                    />
                  )}
                </View>
              </TouchableOpacity>

              {cashEnabledOnPlatform && (
                <TouchableOpacity
                  onPress={() => setPaymentMethod("card_on_delivery")}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    padding: 14,
                    borderRadius: 12,
                    borderWidth: 1.5,
                    borderColor: paymentMethod === "card_on_delivery" ? PRIMARY : "#E5E7EB",
                    backgroundColor:
                      paymentMethod === "card_on_delivery" ? "rgba(255,0,119,0.04)" : "#fff",
                  }}
                >
                  <Ionicons
                    name="wallet-outline"
                    size={22}
                    color={paymentMethod === "card_on_delivery" ? PRIMARY : "#9CA3AF"}
                  />
                  <View style={{ flex: 1, marginStart: 12 }}>
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: "600",
                        color: paymentMethod === "card_on_delivery" ? PRIMARY : "#374151",
                      }}
                    >
                      {fulfillment === "delivery" ? pc("payAtDelivery") : pc("payAtCollection")}
                    </Text>
                    <Text style={{ fontSize: 11, color: "#9CA3AF", marginTop: 2 }}>
                      {pc("payAtFulfillmentHint")}
                    </Text>
                  </View>
                  <View
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: 10,
                      borderWidth: 2,
                      borderColor: paymentMethod === "card_on_delivery" ? PRIMARY : "#D1D5DB",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {paymentMethod === "card_on_delivery" && (
                      <View
                        style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: PRIMARY }}
                      />
                    )}
                  </View>
                </TouchableOpacity>
              )}

              {paymentMethod === "paystack" && user && savedCards.length > 0 && (
                <View style={{ marginTop: 12 }}>
                  <Text
                    style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 8 }}
                  >
                    {pc("card")}
                  </Text>
                  <TouchableOpacity
                    onPress={() => {
                      setUseNewCard(false);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1.5,
                      borderColor: !useNewCard ? PRIMARY : "#E5E7EB",
                      marginBottom: 6,
                    }}
                  >
                    <View
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 9,
                        borderWidth: 2,
                        borderColor: !useNewCard ? PRIMARY : "#D1D5DB",
                        marginEnd: 10,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {!useNewCard ? (
                        <View
                          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: PRIMARY }}
                        />
                      ) : null}
                    </View>
                    <Text style={{ flex: 1, fontSize: 14, color: "#374151" }}>{pc("useSavedCard")}</Text>
                  </TouchableOpacity>
                  {!useNewCard
                    ? savedCards.map((c) => {
                        const expiry =
                          c.expiry_label ??
                          (c.expiry_month && c.expiry_year
                            ? `${String(c.expiry_month).padStart(2, "0")}/${String(c.expiry_year).slice(-2)}`
                            : null);
                        return (
                          <TouchableOpacity
                            key={c.id}
                            onPress={() => setSelectedCardId(c.id)}
                            style={{ paddingVertical: 6, paddingStart: 32 }}
                          >
                            <Text
                              style={{
                                fontSize: 13,
                                color: selectedCardId === c.id ? PRIMARY : "#6B7280",
                                fontWeight: selectedCardId === c.id ? "700" : "400",
                              }}
                            >
                              {pc("cardLast4", { last4: c.last4 ?? "0000" })}
                              {c.is_default ? pc("cardDefault") : ""}
                            </Text>
                            {expiry ? (
                              <Text style={{ fontSize: 11, color: "#9CA3AF", paddingTop: 2 }}>
                                {pc("cardExpires", { expiry })}
                              </Text>
                            ) : null}
                          </TouchableOpacity>
                        );
                      })
                    : null}
                  {!useNewCard ? (
                    <TouchableOpacity
                      onPress={() => router.push("/account-settings/payments")}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      style={{ paddingVertical: 6, paddingStart: 32, marginBottom: 4 }}
                      accessibilityRole="link"
                      accessibilityLabel={pc("manageSavedCards")}
                    >
                      <Text style={{ fontSize: 12, color: PRIMARY, fontWeight: "600" }}>
                        {pc("manageSavedCards")}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={() => setUseNewCard(true)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1.5,
                      borderColor: useNewCard ? PRIMARY : "#E5E7EB",
                      marginTop: 4,
                    }}
                  >
                    <View
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 9,
                        borderWidth: 2,
                        borderColor: useNewCard ? PRIMARY : "#D1D5DB",
                        marginEnd: 10,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {useNewCard ? (
                        <View
                          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: PRIMARY }}
                        />
                      ) : null}
                    </View>
                    <Text style={{ flex: 1, fontSize: 14, color: "#374151" }}>
                      {pc("useDifferentCard")}
                    </Text>
                  </TouchableOpacity>
                </View>
              )}

              {paymentMethod === "paystack" && user && walletBalance > 0 && (
                <Pressable
                  onPress={() => setUseWallet(!useWallet)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingVertical: 12,
                    paddingHorizontal: 14,
                    marginTop: 8,
                    borderRadius: 12,
                    borderWidth: 1.5,
                    borderColor: useWallet ? PRIMARY : "#E5E7EB",
                    backgroundColor: useWallet ? "rgba(255,0,119,0.04)" : "#F9FAFB",
                  }}
                >
                  <View
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 6,
                      borderWidth: 2,
                      marginEnd: 10,
                      borderColor: useWallet ? PRIMARY : "#9CA3AF",
                      backgroundColor: useWallet ? PRIMARY : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {useWallet && <Ionicons name="checkmark" size={14} color="#fff" />}
                  </View>
                  <Ionicons
                    name="wallet-outline"
                    size={18}
                    color={useWallet ? PRIMARY : "#6B7280"}
                    style={{ marginEnd: 10 }}
                  />
                  <Text
                    style={{
                      flex: 1,
                      fontWeight: "500",
                      color: useWallet ? PRIMARY : "#374151",
                      fontSize: 14,
                    }}
                  >
                    {pc("useWalletBalance", { amount: fmt(walletBalance) })}
                  </Text>
                </Pressable>
              )}
              {paymentMethod === "paystack" && useWallet && walletBalance > 0 && (
                <Text style={{ fontSize: 12, color: "#6B7280", marginTop: 6, paddingHorizontal: 4 }}>
                  {pc("walletAppliesFirst", {
                    amount: fmt(cardPayTotal),
                  })}
                </Text>
              )}
            </View>

            {paymentMethod === "paystack" && platformFeeConfig.show && platformFee > 0 && (
              <View
                style={{
                  marginTop: 12,
                  padding: 12,
                  backgroundColor: "#FFF7ED",
                  borderRadius: 10,
                  flexDirection: "row",
                  alignItems: "center",
                }}
              >
                <Ionicons name="information-circle-outline" size={16} color="#F59E0B" />
                <Text style={{ fontSize: 12, color: "#92400E", marginStart: 8, flex: 1 }}>
                  {pc("platformFeeApplies", { amount: fmt(platformFee) })}
                </Text>
              </View>
            )}
            {!cashEnabledOnPlatform && (
              <View
                style={{
                  marginTop: 12,
                  padding: 12,
                  backgroundColor: "#EFF6FF",
                  borderRadius: 10,
                  flexDirection: "row",
                  alignItems: "center",
                }}
              >
                <Ionicons name="information-circle-outline" size={16} color="#1D4ED8" />
                <Text style={{ fontSize: 12, color: "#1E3A8A", marginStart: 8, flex: 1 }}>
                  {pc("payAtCollectionDisabled")}
                </Text>
              </View>
            )}
          </View>

          {/* Order summary */}
          <View style={{ backgroundColor: "#fff", padding: contentPadding, marginBottom: 12 }}>
            <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 14 }}>
              {pc("orderSummary")}
            </Text>
            {providerCart?.items.map((item) => (
              <View
                key={item.id}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  paddingVertical: 8,
                  borderBottomWidth: 1,
                  borderBottomColor: "#F9FAFB",
                }}
              >
                <View style={{ flex: 1, marginEnd: 8 }}>
                  <Text style={{ fontSize: 14, color: "#374151" }} numberOfLines={1}>
                    {pc("lineItemQty", {
                      name: item.product?.name ?? pc("itemFallback"),
                      quantity: item.quantity,
                    })}
                  </Text>
                  {(item as any).product_variant?.option_values &&
                    Object.keys((item as any).product_variant.option_values).length > 0 && (
                      <Text style={{ fontSize: 12, color: "#9CA3AF" }} numberOfLines={1}>
                        {Object.values((item as any).product_variant.option_values).join(", ")}
                      </Text>
                    )}
                </View>
                <Text style={{ fontSize: 14, fontWeight: "600", color: "#111827" }}>
                  {fmt(
                    multiplyMoney(
                      typeof item.effective_price === "number"
                        ? item.effective_price
                        : (item.product?.retail_price ?? 0),
                      item.quantity,
                    )
                  )}
                </Text>
              </View>
            ))}

            <View
              style={{
                marginTop: 12,
                paddingTop: 12,
                borderTopWidth: 1,
                borderTopColor: "#E5E7EB",
              }}
            >
              <View
                style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
              >
                <Text style={{ fontSize: 14, color: "#6B7280" }}>{pc("subtotal")}</Text>
                <Text style={{ fontSize: 14, color: "#111827" }}>{fmt(subtotal)}</Text>
              </View>
              {promotionDiscount > 0 && (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
                >
                  <Text style={{ fontSize: 14, color: "#6B7280" }}>
                    {pc("discount", undefined, "Discount")}
                  </Text>
                  <Text style={{ fontSize: 14, color: "#059669" }}>−{fmt(promotionDiscount)}</Text>
                </View>
              )}
              {taxAmount > 0 && (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
                >
                  <Text style={{ fontSize: 14, color: "#6B7280" }}>{pc("tax")}</Text>
                  <Text style={{ fontSize: 14, color: "#111827" }}>{fmt(taxAmount)}</Text>
                </View>
              )}
              {fulfillment === "delivery" && (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
                >
                  <Text style={{ fontSize: 14, color: "#6B7280", flex: 1, marginEnd: 8 }}>
                    {!user
                      ? pc("feeEstimateGuest")
                      : deliveryFeePending
                        ? pc("deliveryFeeCalculating")
                        : pc("delivery")}
                  </Text>
                  <Text style={{ fontSize: 14, color: deliveryFee === 0 ? "#22C55E" : "#111827" }}>
                    {!user
                      ? guestDeliveryEstimate == null
                        ? "—"
                        : deliveryFee === 0
                          ? pc("free")
                          : fmt(deliveryFee)
                      : deliveryFeeUnknown
                        ? pc("feeEstimateGuest")
                        : deliveryFeePending
                          ? "…"
                          : deliveryFee === 0
                            ? pc("free")
                            : fmt(deliveryFee)}
                  </Text>
                </View>
              )}
              {platformFee > 0 && platformFeeConfig.show && (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
                >
                  <Text style={{ fontSize: 14, color: "#6B7280" }}>{pc("platformFee")}</Text>
                  <Text style={{ fontSize: 14, color: "#111827" }}>{fmt(platformFee)}</Text>
                </View>
              )}
              {giftCredit > 0 ? (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}
                >
                  <Text style={{ fontSize: 14, color: "#059669" }}>{t("checkout.giftCard")}</Text>
                  <Text style={{ fontSize: 14, color: "#059669", fontWeight: "600" }}>
                    −{fmt(giftCredit)}
                  </Text>
                </View>
              ) : null}
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  marginTop: 8,
                  paddingTop: 8,
                  borderTopWidth: 1,
                  borderTopColor: "#E5E7EB",
                }}
              >
                <Text style={{ fontSize: 18, fontWeight: "700", color: "#111827" }}>
                  {pc("total")}
                </Text>
                <Text style={{ fontSize: 18, fontWeight: "700", color: PRIMARY }}>
                  {fmt(total)}
                </Text>
              </View>
              {paymentMethod === "paystack" && cardPayTotal < total - 0.005 ? (
                <View
                  style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 8 }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "600", color: "#111827" }}>
                    {pc("amountDue", undefined, "Amount due")}
                  </Text>
                  <Text style={{ fontSize: 15, fontWeight: "700", color: PRIMARY }}>
                    {fmt(cardPayTotal)}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        </ScrollView>

        {/* Place Order button */}
        <View
          style={{
            paddingHorizontal: contentPadding,
            paddingVertical: 14,
            backgroundColor: "#fff",
            borderTopWidth: 1,
            borderTopColor: "#F3F4F6",
            ...Shadows.tabBar,
          }}
        >
          <TouchableOpacity
            onPress={handlePlaceOrder}
            disabled={placing || deliveryPreviewBlocked || deliveryFeePending}
            style={{
              backgroundColor: PRIMARY,
              borderRadius: 14,
              paddingVertical: 16,
              alignItems: "center",
              opacity: placing || deliveryPreviewBlocked || deliveryFeePending ? 0.7 : 1,
              ...constraintStyle,
            }}
            accessibilityRole="button"
            accessibilityLabel={pc("placeOrderA11y")}
            accessibilityHint={pc("placeOrderHint")}
          >
            {placing ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={{ color: "#fff", fontSize: 17, fontWeight: "700" }}>
                {paymentMethod === "paystack"
                  ? pc("payOrderCta", { amount: fmt(cardPayTotal) })
                  : pc("placeOrderCta", { amount: fmt(total) })}
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </SafeAreaView>
      {paystackHostedCheckout.modal}
    </>
  );
}
