"use client";

import React, { useState, useMemo, useEffect, useRef } from "react";

function calendarDay(value: string): Date {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(year, month - 1, day);
}
import { cn } from "@/lib/utils";
import {
  CreditCard,
  Banknote,
  Smartphone,
  Gift,
  Wallet,
  Check,
  Tag,
  Mail,
  Printer,
  ChevronRight,
  Clock
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { useTenantLocaleTag } from "@/hooks/useTenantLocaleTag";
import Link from "next/link";
import { CardMachineCollectDialog } from "@/components/provider-portal/CardMachineCollectDialog";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import { usePaycloudCollectReady } from "@/hooks/usePaycloudCollectReady";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import {
  formatPaycloudCollectLabel,
  PAYCLOUD_SETUP_LABEL,
} from "@/lib/payments/paycloud-collect-cta";
import { useTranslation } from "@beautonomi/i18n";
import { addMoney, multiplyMoney, normalizeTipPercentPresets, percentOf, subtractMoney } from "@beautonomi/utils";

interface ServiceItem {
  id: string;
  name: string;
  price: number;
  duration_minutes: number;
  quantity: number;
}

interface ProductItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
}

interface CheckoutData {
  appointment_id: string;
  client_id: string;
  client_name: string;
  client_email?: string;
  team_member_name: string;
  scheduled_date: string;
  scheduled_time: string;
  services: ServiceItem[];
  products?: ProductItem[];
  /** Balance still owed on the booking. VAT, travel, and fees are already inside it. */
  amountDue?: number;
}

interface CheckoutDialogProps {
  isOpen: boolean;
  onClose: () => void;
  checkoutData: CheckoutData | null;
  bookingLocationId?: string | null;
  /** Apply till tip and discount before the card machine captures, so the charge matches the booking. */
  onBeforeCardCharge?: (tipAmount: number, discountAmount: number) => Promise<void>;
  /** Undo that adjustment when the machine is closed before a capture. */
  onRevertCardCharge?: (tipAmount: number, discountAmount: number) => Promise<void>;
  /**
   * Save the gift-card half of a split before the card machine charges the rest.
   * The machine must not be asked to collect money the gift card already covers.
   */
  onPrepareSplitCard?: (input: {
    discountAmount: number;
    giftCode: string;
    giftAmount: number;
  }) => Promise<void>;
  onComplete: (
    paymentMethod: string,
    tipAmount: number,
    discountAmount: number,
    notes: string,
    options?: {
      sendReceipt?: boolean;
      paycloudSettled?: boolean;
      yocoSettled?: boolean;
      gift_card_code?: string;
      gift_card_amount?: number;
      payments?: Array<{ method: string; amount: number; reference?: string | null }>;
      secondary_payment_method?: "cash" | "card";
    },
  ) => void | Promise<void>;
}

type PaymentMethod = "card" | "cash" | "mobile" | "gift_card" | "split";

const PAYMENT_METHODS: { id: PaymentMethod; nameKey: string; descriptionKey: string; icon: React.ElementType }[] = [
  { id: "cash", nameKey: "methodCash", descriptionKey: "methodCashDesc", icon: Banknote },
  { id: "card", nameKey: "methodCard", descriptionKey: "methodCardDesc", icon: CreditCard },
  { id: "mobile", nameKey: "methodMobile", descriptionKey: "methodMobileDesc", icon: Smartphone },
  { id: "gift_card", nameKey: "methodGiftCard", descriptionKey: "methodGiftCardDesc", icon: Gift },
  { id: "split", nameKey: "methodSplit", descriptionKey: "methodSplitDesc", icon: Wallet },
];

export function CheckoutDialog({
  isOpen,
  onClose,
  checkoutData,
  bookingLocationId = null,
  onComplete,
  onBeforeCardCharge,
  onRevertCardCharge,
  onPrepareSplitCard,
}: CheckoutDialogProps) {
  const { t } = useTranslation();
  const locale = useTenantLocaleTag();
  const paycloudEnabled = useFeatureFlag("payment_paycloud");
  const yocoEnabled = useFeatureFlag("payment_yoco");
  const giftCardsEnabled = useFeatureFlag("gift_cards");
  const { currency: tenantCurrency, format: formatProviderMoney } = useProviderMoneyFormat();
  const { ready: paycloudReady, blockers, terminals } = usePaycloudCollectReady();
  const paycloudInFlight = (terminals?.inFlight ?? 0) > 0;
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("card");
  const [tipPercentage, setTipPercentage] = useState(0);
  const [customTip, setCustomTip] = useState("");
  const [discountType, setDiscountType] = useState<"percentage" | "fixed">("percentage");
  const [discountValue, setDiscountValue] = useState("");
  const [promoCode, setPromoCode] = useState("");
  const [notes, setNotes] = useState("");
  const [sendReceipt, setSendReceipt] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [step, setStep] = useState<"review" | "payment" | "complete">("review");
  const [cardMachineOpen, setCardMachineOpen] = useState(false);
  const cardBillPreparedRef = useRef(false);
  const splitCardPreparedRef = useRef(false);
  const cardBillCapturedRef = useRef(false);
  const [terminalCharge, setTerminalCharge] = useState<{ amount: number; tip: number } | null>(null);
  const [giftCardCode, setGiftCardCode] = useState("");
  const [giftCardAmount, setGiftCardAmount] = useState("");
  const [splitSecondaryMethod, setSplitSecondaryMethod] = useState<"cash" | "card">("cash");
  const [splitPrimaryAmount, setSplitPrimaryAmount] = useState("");
  const [acceptCash, setAcceptCash] = useState(true);
  const [acceptCard, setAcceptCard] = useState(true);
  const [tipPresetPercents, setTipPresetPercents] = useState<number[]>([0, 10, 15, 20, 25]);
  const [paymentsCurrency, setPaymentsCurrency] = useState<string>(LAST_RESORT_CURRENCY);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void import("@/lib/http/fetcher").then(({ fetcher }) =>
      fetcher.get<{
        data?: { acceptCash?: boolean; acceptCard?: boolean; tipPresets?: number[]; currency?: string };
      }>("/api/provider/settings/payments"),
    )
      .then((res) => {
        if (cancelled) return;
        const data =
          (res as {
            data?: {
              acceptCash?: boolean;
              acceptCard?: boolean;
              tipPresets?: number[];
              currency?: string;
            };
          })?.data ?? res;
        setAcceptCash((data as { acceptCash?: boolean })?.acceptCash !== false);
        setAcceptCard((data as { acceptCard?: boolean })?.acceptCard !== false);
        const presets = normalizeTipPercentPresets((data as { tipPresets?: number[] })?.tipPresets);
        setTipPresetPercents([0, ...presets]);
        const cur = (data as { currency?: string })?.currency?.trim();
        if (cur) setPaymentsCurrency(cur);
      })
      .catch(() => {
        if (!cancelled) {
          setAcceptCash(true);
          setAcceptCard(true);
          setTipPresetPercents([0, 10, 15, 20, 25]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Calculate totals
  const calculations = useMemo(() => {
    if (!checkoutData) return { subtotal: 0, discount: 0, tip: 0, total: 0 };

    const servicesTotal = checkoutData.services.reduce(
      (sum, s) => addMoney(sum, multiplyMoney(s.price, s.quantity)),
      0
    );
    const productsTotal = checkoutData.products?.reduce(
      (sum, p) => addMoney(sum, multiplyMoney(p.price, p.quantity)),
      0
    ) || 0;
    const lineSum = addMoney(servicesTotal, productsTotal);
    const bookedBalance = Number(checkoutData.amountDue);
    const subtotal = Number.isFinite(bookedBalance) ? Math.max(0, bookedBalance) : lineSum;

    let discount = 0;
    if (discountValue) {
      if (discountType === "percentage") {
        discount = percentOf(subtotal, parseFloat(discountValue) || 0, paymentsCurrency);
      } else {
        discount = parseFloat(discountValue);
      }
    }

    const afterDiscount = Math.max(0, subtractMoney(subtotal, discount, paymentsCurrency));

    let tip = 0;
    if (customTip) {
      tip = parseFloat(customTip);
    } else if (tipPercentage > 0) {
      tip = percentOf(afterDiscount, tipPercentage, paymentsCurrency);
    }

    const total = addMoney(afterDiscount, tip, paymentsCurrency);

    return { subtotal, discount, tip, total };
  }, [checkoutData, discountType, discountValue, tipPercentage, customTip, paymentsCurrency]);

  const formatCurrency = (amount: number) => formatProviderMoney(amount);

  const visiblePaymentMethods = useMemo(() => {
    let methods = PAYMENT_METHODS;
    if (!acceptCash) {
      methods = methods.filter((m) => m.id !== "cash");
    }
    if (!acceptCard) {
      methods = methods.filter((m) => m.id !== "card" && m.id !== "mobile");
    }
    if (!paycloudEnabled && !yocoEnabled) {
      methods = methods.filter((m) => m.id !== "card");
    }
    if (!giftCardsEnabled) {
      methods = methods.filter((m) => m.id !== "gift_card");
    }
    return methods;
  }, [paycloudEnabled, yocoEnabled, giftCardsEnabled, acceptCash, acceptCard]);

  useEffect(() => {
    if (visiblePaymentMethods.some((m) => m.id === paymentMethod)) return;
    const fallback = visiblePaymentMethods[0]?.id ?? "cash";
    setPaymentMethod(fallback as PaymentMethod);
  }, [visiblePaymentMethods, paymentMethod]);

  const cardMachineCollectEnabled = yocoEnabled || paycloudEnabled;

  const cardCollectLabel =
    paycloudReady || paycloudInFlight
      ? formatPaycloudCollectLabel({
          context: "booking",
          amount: calculations.total,
          currency: tenantCurrency || LAST_RESORT_CURRENCY,
          inFlight: paycloudInFlight,
        })
      : PAYCLOUD_SETUP_LABEL;

  const buildCheckoutOptions = () => {
    const opts: {
      sendReceipt: boolean;
      gift_card_code?: string;
      gift_card_amount?: number;
      payments?: Array<{ method: string; amount: number }>;
      secondary_payment_method?: "cash" | "card";
    } = { sendReceipt };
    if (paymentMethod === "gift_card") {
      const amt = parseFloat(giftCardAmount) || calculations.total;
      if (giftCardCode.trim() && Number.isFinite(amt) && amt > 0) {
        opts.gift_card_code = giftCardCode.trim().toUpperCase();
        opts.gift_card_amount = amt;
      }
    }
    if (paymentMethod === "split") {
      const primary = parseFloat(splitPrimaryAmount);
      if (Number.isFinite(primary) && primary > 0) {
        const secondary = Math.max(0, subtractMoney(calculations.total, primary));
        opts.secondary_payment_method = splitSecondaryMethod;
        opts.payments = [
          { method: "gift_card", amount: primary },
          { method: splitSecondaryMethod, amount: secondary },
        ];
        if (giftCardCode.trim()) {
          opts.gift_card_code = giftCardCode.trim().toUpperCase();
          opts.gift_card_amount = primary;
        }
      }
    }
    return opts;
  };

  const handleCardMachineOpenChange = (open: boolean) => {
    setCardMachineOpen(open);
    if (open || cardBillCapturedRef.current || (!cardBillPreparedRef.current && !splitCardPreparedRef.current)) return;
    cardBillPreparedRef.current = false;
    splitCardPreparedRef.current = false;
    void onRevertCardCharge?.(calculations.tip, calculations.discount);
  };

  const handleComplete = async () => {
    if (paymentMethod === "card") {
      if (cardMachineCollectEnabled) {
        if ((calculations.tip > 0 || calculations.discount > 0) && onBeforeCardCharge) {
          if (cardBillPreparedRef.current) {
            setTerminalCharge({ amount: calculations.total, tip: calculations.tip });
            setCardMachineOpen(true);
            return;
          }
          cardBillPreparedRef.current = true;
          setIsProcessing(true);
          try {
            await onBeforeCardCharge(calculations.tip, calculations.discount);
            cardBillCapturedRef.current = false;
          } catch (error) {
            cardBillPreparedRef.current = false;
            console.error("Checkout bill adjustment failed:", error);
            return;
          } finally {
            setIsProcessing(false);
          }
        }
        setTerminalCharge({ amount: calculations.total, tip: calculations.tip });
        setCardMachineOpen(true);
        return;
      }
    }
    if (
      paymentMethod === "split" &&
      splitSecondaryMethod === "card" &&
      cardMachineCollectEnabled &&
      onPrepareSplitCard
    ) {
      const primary = parseFloat(splitPrimaryAmount);
      const secondary = subtractMoney(calculations.total, primary, paymentsCurrency);
      if (!giftCardCode.trim() || !Number.isFinite(primary) || primary <= 0 || secondary <= 0.01) {
        return;
      }
      const baseAfterDiscount = Math.max(0, subtractMoney(calculations.total, calculations.tip, paymentsCurrency));
      const unpaidTip = Math.max(
        0,
        subtractMoney(
          calculations.tip,
          Math.max(0, subtractMoney(primary, baseAfterDiscount, paymentsCurrency)),
          paymentsCurrency,
        ),
      );
      if (!splitCardPreparedRef.current) {
        splitCardPreparedRef.current = true;
        setIsProcessing(true);
        try {
          await onPrepareSplitCard({
            discountAmount: calculations.discount,
            giftCode: giftCardCode.trim().toUpperCase(),
            giftAmount: primary,
          });
          cardBillCapturedRef.current = false;
        } catch (error) {
          splitCardPreparedRef.current = false;
          console.error("Split gift preparation failed:", error);
          return;
        } finally {
          setIsProcessing(false);
        }
      }
      setTerminalCharge({ amount: secondary, tip: unpaidTip });
      setCardMachineOpen(true);
      return;
    }
    if (paymentMethod === "gift_card" && (!giftCardCode.trim() || !giftCardAmount.trim())) {
      return;
    }
    if (paymentMethod === "split") {
      const primary = parseFloat(splitPrimaryAmount);
      if (!giftCardCode.trim() || !Number.isFinite(primary) || primary <= 0) {
        return;
      }
      if (Math.abs(primary - calculations.total) < 0.005) {
        return;
      }
    }
    setIsProcessing(true);
    try {
      await onComplete(
        paymentMethod,
        calculations.tip,
        calculations.discount,
        notes,
        buildCheckoutOptions(),
      );
      setStep("complete");
      // Auto-close after 2 seconds on success
      setTimeout(() => {
        onClose();
      }, 2000);
    } catch (error) {
      console.error("Checkout failed:", error);
      // Don't set step to complete if there was an error
      // The error will be handled by the parent component
      throw error; // Re-throw so parent knows it failed
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCardMachineSuccess = async (info?: { provider: "yoco" | "paycloud" }) => {
    cardBillCapturedRef.current = true;
    cardBillPreparedRef.current = false;
    setCardMachineOpen(false);
    setIsProcessing(true);
    try {
      await onComplete("card", calculations.tip, calculations.discount, notes, {
        sendReceipt,
        yocoSettled: info?.provider === "yoco",
        paycloudSettled: info?.provider === "paycloud",
      });
      setStep("complete");
      setTimeout(() => {
        onClose();
      }, 2000);
    } catch (error) {
      console.error("Checkout failed after card machine payment:", error);
      throw error;
    } finally {
      setIsProcessing(false);
    }
  };

  const handleClose = () => {
    setStep("review");
    setPaymentMethod("card");
    setTipPercentage(0);
    setCustomTip("");
    setDiscountValue("");
    setPromoCode("");
    setNotes("");
    setCardMachineOpen(false);
    onClose();
  };

  if (!checkoutData) return null;

  return (
    <>
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-hidden flex flex-col p-0">
        {/* Header */}
        <DialogHeader className="px-6 pt-6 pb-4 bg-gradient-to-r from-primary to-[#FF6B35] text-white rounded-t-lg">
          <div className="flex items-center justify-between">
            <div>
              <DialogTitle className="text-xl font-bold text-white">
                {step === "complete" ? t("web.provider.portal.checkoutDialog.paymentComplete") : t("web.provider.portal.checkoutDialog.checkout")}
              </DialogTitle>
              <DialogDescription className="text-white/80 mt-1">
                {checkoutData.client_name} • {checkoutData.team_member_name}
              </DialogDescription>
            </div>
            <div className="text-end">
              <p className="text-sm text-white/70">
                {calendarDay(checkoutData.scheduled_date).toLocaleDateString(locale, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                })}
              </p>
              <p className="text-lg font-bold">{checkoutData.scheduled_time}</p>
            </div>
          </div>
        </DialogHeader>

        {step === "complete" ? (
          /* Success State */
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <div className="w-20 h-20 rounded-full bg-green-100 flex items-center justify-center mb-4">
              <Check className="w-10 h-10 text-green-600" />
            </div>
            <h3 className="text-2xl font-bold mb-2">{t("web.provider.portal.checkoutDialog.paymentSuccessful")}</h3>
            <p className="text-gray-600 mb-6">
              {t("web.provider.portal.checkoutDialog.paidVia", {
                amount: formatCurrency(calculations.total),
                method: t(`web.provider.portal.checkoutDialog.${PAYMENT_METHODS.find((m) => m.id === paymentMethod)?.nameKey ?? "methodCard"}`),
              })}
            </p>

            <div className="flex gap-3 w-full max-w-xs">
              <Button 
                variant="outline" 
                className="flex-1" 
                onClick={async () => {
                  try {
                    const { providerApi } = await import("@/lib/provider-portal/api");
                    const blob = await providerApi.printReceipt(checkoutData.appointment_id);
                    const url = window.URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = `receipt-${checkoutData.appointment_id}.pdf`;
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                    window.URL.revokeObjectURL(url);
                  } catch (error) {
                    console.error("Failed to print receipt:", error);
                    alert(t("web.provider.portal.checkoutDialog.printFailed"));
                  }
                }}
              >
                <Printer className="w-4 h-4 me-2" />
                {t("web.provider.portal.checkoutDialog.print")}
              </Button>
              <Button 
                variant="outline" 
                className="flex-1" 
                onClick={async () => {
                  try {
                    const { providerApi } = await import("@/lib/provider-portal/api");
                    await providerApi.sendReceiptEmail(
                      checkoutData.appointment_id,
                      checkoutData.client_email
                    );
                    alert(t("web.provider.portal.checkoutDialog.receiptSent"));
                  } catch (error) {
                    console.error("Failed to send receipt:", error);
                    alert(t("web.provider.portal.checkoutDialog.sendReceiptFailed"));
                  }
                }}
              >
                <Mail className="w-4 h-4 me-2" />
                {t("web.provider.portal.checkoutDialog.email")}
              </Button>
            </div>

            <Button
              onClick={handleClose}
              className="mt-6 bg-primary hover:bg-primary-hover"
            >
              {t("web.provider.portal.checkoutDialog.done")}
            </Button>
          </div>
        ) : (
          <>
            {/* Content */}
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
              {step === "review" && (
                <>
                  {/* Services */}
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">
                      {t("web.provider.portal.checkoutDialog.services")}
                    </h3>
                    {checkoutData.services.map((service) => (
                      <div
                        key={service.id}
                        className="flex items-center justify-between py-2"
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center">
                            <Clock className="w-4 h-4 text-primary" />
                          </div>
                          <div>
                            <p className="font-medium">{service.name}</p>
                            <p className="text-xs text-gray-500">
                              {t("web.provider.portal.checkoutDialog.durationMin", { count: service.duration_minutes })}
                              {service.quantity > 1 && ` × ${service.quantity}`}
                            </p>
                          </div>
                        </div>
                        <p className="font-semibold">
                          {formatCurrency(multiplyMoney(service.price, service.quantity))}
                        </p>
                      </div>
                    ))}
                  </div>

                  {/* Products */}
                  {checkoutData.products && checkoutData.products.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">
                        {t("web.provider.portal.checkoutDialog.products")}
                      </h3>
                      {checkoutData.products.map((product) => (
                        <div
                          key={product.id}
                          className="flex items-center justify-between py-2"
                        >
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 rounded-full bg-purple-100 flex items-center justify-center">
                              <Tag className="w-4 h-4 text-purple-600" />
                            </div>
                            <div>
                              <p className="font-medium">{product.name}</p>
                              <p className="text-xs text-gray-500">
                                {t("web.provider.portal.checkoutDialog.qty", { count: product.quantity })}
                              </p>
                            </div>
                          </div>
                          <p className="font-semibold">
                            {formatCurrency(multiplyMoney(product.price, product.quantity))}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}

                  <Separator />

                  {/* Discount */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <Label className="text-sm font-semibold">{t("web.provider.portal.checkoutDialog.discount")}</Label>
                      <div className="flex items-center gap-2">
                        <Select
                          value={discountType}
                          onValueChange={(v) =>
                            setDiscountType(v as "percentage" | "fixed")
                          }
                        >
                          <SelectTrigger className="w-24 h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="percentage">%</SelectItem>
                            <SelectItem value="fixed">{t("web.provider.portal.checkoutDialog.discountFixedUnit")}</SelectItem>
                          </SelectContent>
                        </Select>
                        <Input
                          type="number"
                          value={discountValue}
                          onChange={(e) => setDiscountValue(e.target.value)}
                          placeholder="0"
                          className="w-20 h-8"
                        />
                      </div>
                    </div>

                    {/* Promo Code */}
                    <div className="flex gap-2">
                      <Input
                        value={promoCode}
                        onChange={(e) => setPromoCode(e.target.value)}
                        placeholder={t("web.provider.portal.checkoutDialog.promoCode")}
                        className="h-9"
                      />
                      <Button variant="outline" size="sm" type="button" disabled title={t("web.provider.portal.checkoutDialog.promoComingSoon")}>
                        {t("web.provider.portal.checkoutDialog.apply")}
                      </Button>
                    </div>
                  </div>

                  <Separator />

                  {/* Tip Selection */}
                  <div className="space-y-3">
                    <Label className="text-sm font-semibold">{t("web.provider.portal.checkoutDialog.addTip")}</Label>
                    <div
                      className="grid gap-2"
                      style={{
                        gridTemplateColumns: `repeat(${Math.min(tipPresetPercents.length, 5)}, minmax(0, 1fr))`,
                      }}
                    >
                      {tipPresetPercents.map((percent) => {
                        const afterDiscount = Math.max(
                          0,
                          subtractMoney(calculations.subtotal, calculations.discount),
                        );
                        const tipForPercent =
                          percent > 0 ? percentOf(afterDiscount, percent, paymentsCurrency) : 0;
                        return (
                        <Button
                          key={percent}
                          type="button"
                          variant={tipPercentage === percent && !customTip ? "default" : "outline"}
                          className={cn(
                            "h-12 flex flex-col",
                            tipPercentage === percent && !customTip && "bg-primary hover:bg-primary-hover"
                          )}
                          onClick={() => {
                            setTipPercentage(percent);
                            setCustomTip("");
                          }}
                        >
                          <span className="text-xs">{percent}%</span>
                          <span className="text-[10px] opacity-70">
                            {formatCurrency(tipForPercent)}
                          </span>
                        </Button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        value={customTip}
                        onChange={(e) => {
                          setCustomTip(e.target.value);
                          setTipPercentage(0);
                        }}
                        placeholder={t("web.provider.portal.checkoutDialog.customAmount")}
                        className="h-9"
                      />
                    </div>
                  </div>
                </>
              )}

              {step === "payment" && (
                <>
                  {/* Payment Method Selection - Mangomint style */}
                  <div className="space-y-3">
                    <Label className="text-sm font-semibold">{t("web.provider.portal.checkoutDialog.paymentMethod")}</Label>
                    <div className="grid grid-cols-2 gap-2">
                      {visiblePaymentMethods.map((method) => {
                        const Icon = method.icon;
                        const isSelected = paymentMethod === method.id;
                        const isCardSetupBlocked =
                          method.id === "card" &&
                          cardMachineCollectEnabled &&
                          !yocoEnabled &&
                          paycloudEnabled &&
                          !paycloudReady &&
                          !paycloudInFlight;
                        const displayName =
                          method.id === "card" && paycloudEnabled && !yocoEnabled
                            ? cardCollectLabel
                            : t(`web.provider.portal.checkoutDialog.${method.nameKey}`);
                        const displayDescription =
                          method.id === "card" && isCardSetupBlocked
                            ? t("web.provider.portal.checkoutDialog.cardSetupBlocked")
                            : t(`web.provider.portal.checkoutDialog.${method.descriptionKey}`);
                        const cardSetupHref = blockers[0]?.href ?? "/provider/settings/sales/card-machines";
                        if (isCardSetupBlocked) {
                          return (
                            <Link
                              key={method.id}
                              href={cardSetupHref}
                              className={cn(
                                "relative p-3 rounded-xl border-2 text-start transition-all",
                                "border-amber-200 hover:border-amber-300 bg-amber-50/50",
                              )}
                            >
                              <div className="flex items-start gap-3">
                                <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 bg-amber-100 text-amber-700">
                                  <Icon className="w-4 h-4" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p className="font-medium text-sm text-amber-900">{displayName}</p>
                                  <p className="text-xs text-amber-700/80 mt-0.5">{displayDescription}</p>
                                </div>
                              </div>
                            </Link>
                          );
                        }
                        return (
                          <button
                            key={method.id}
                            type="button"
                            className={cn(
                              "relative p-3 rounded-xl border-2 text-start transition-all",
                              isSelected 
                                ? "border-primary bg-primary/5 shadow-sm" 
                                : "border-gray-200 hover:border-gray-300 bg-white"
                            )}
                            onClick={() => setPaymentMethod(method.id)}
                          >
                            {isSelected && (
                              <div className="absolute top-2 end-2 w-4 h-4 rounded-full bg-primary flex items-center justify-center">
                                <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                </svg>
                              </div>
                            )}
                            <div className="flex items-start gap-3">
                              <div className={cn(
                                "w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0",
                                isSelected ? "bg-primary/10 text-primary" : "bg-gray-100 text-gray-500"
                              )}>
                                <Icon className="w-4 h-4" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className={cn(
                                  "font-medium text-sm",
                                  isSelected ? "text-primary" : "text-gray-900"
                                )}>
                                  {displayName}
                                </p>
                                <p className="text-xs text-gray-500 mt-0.5">{displayDescription}</p>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {(paymentMethod === "gift_card" || paymentMethod === "split") && giftCardsEnabled && (
                    <div className="space-y-2">
                      <Label className="text-sm font-semibold">
                        {t("web.provider.portal.checkoutDialog.giftCardCode")}
                      </Label>
                      <Input
                        value={giftCardCode}
                        onChange={(e) => setGiftCardCode(e.target.value.toUpperCase())}
                        placeholder={t("web.provider.portal.checkoutDialog.giftCardPlaceholder")}
                        className="h-9 uppercase"
                      />
                      {paymentMethod === "gift_card" && (
                        <Input
                          type="number"
                          min={0}
                          step="0.01"
                          value={giftCardAmount}
                          onChange={(e) => setGiftCardAmount(e.target.value)}
                          placeholder={t("web.provider.portal.checkoutDialog.giftCardAmount")}
                          className="h-9"
                        />
                      )}
                      {paymentMethod === "split" && (
                        <>
                          <Input
                            type="number"
                            min={0}
                            step="0.01"
                            value={splitPrimaryAmount}
                            onChange={(e) => setSplitPrimaryAmount(e.target.value)}
                            placeholder={t("web.provider.portal.checkoutDialog.splitGiftAmount")}
                            className="h-9"
                          />
                          <Select
                            value={splitSecondaryMethod}
                            onValueChange={(v) => setSplitSecondaryMethod(v as "cash" | "card")}
                          >
                            <SelectTrigger className="h-9">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {acceptCash && (
                                <SelectItem value="cash">
                                  {t("web.provider.portal.checkoutDialog.methodCash")}
                                </SelectItem>
                              )}
                              {acceptCard && (paycloudEnabled || yocoEnabled) && (
                                <SelectItem value="card">
                                  {t("web.provider.portal.checkoutDialog.methodCard")}
                                </SelectItem>
                              )}
                            </SelectContent>
                          </Select>
                        </>
                      )}
                    </div>
                  )}

                  <Separator />

                  {/* Notes */}
                  <div className="space-y-2">
                    <Label className="text-sm font-semibold">{t("web.provider.portal.checkoutDialog.notes")}</Label>
                    <Textarea
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder={t("web.provider.portal.checkoutDialog.notesPlaceholder")}
                      className="h-20 resize-none"
                    />
                  </div>

                  {/* Receipt Options */}
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="send-receipt"
                      checked={sendReceipt}
                      onCheckedChange={(checked) => setSendReceipt(checked as boolean)}
                    />
                    <Label htmlFor="send-receipt" className="text-sm cursor-pointer">
                      {t("web.provider.portal.checkoutDialog.sendReceiptTo", { email: checkoutData.client_email || t("web.provider.portal.checkoutDialog.clientFallback") })}
                    </Label>
                  </div>
                </>
              )}
            </div>

            {/* Footer with Totals */}
            <div className="border-t bg-gray-50 px-6 py-4 space-y-3">
              {/* Totals Summary */}
              <div className="space-y-1 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-600">{t("web.provider.portal.checkoutDialog.subtotal")}</span>
                  <span>{formatCurrency(calculations.subtotal)}</span>
                </div>
                {calculations.discount > 0 && (
                  <div className="flex justify-between text-green-600">
                    <span>{t("web.provider.portal.checkoutDialog.discount")}</span>
                    <span>-{formatCurrency(calculations.discount)}</span>
                  </div>
                )}
                {calculations.tip > 0 && (
                  <div className="flex justify-between">
                    <span className="text-gray-600">{t("web.provider.portal.checkoutDialog.tip")}</span>
                    <span>{formatCurrency(calculations.tip)}</span>
                  </div>
                )}
                <Separator className="my-2" />
                <div className="flex justify-between text-lg font-bold">
                  <span>{t("web.provider.portal.checkoutDialog.total")}</span>
                  <span className="text-primary">{formatCurrency(calculations.total)}</span>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex gap-3">
                {step === "review" ? (
                  <>
                    <Button variant="outline" className="flex-1" onClick={handleClose}>
                      {t("web.provider.portal.checkoutDialog.cancel")}
                    </Button>
                    <Button
                      className="flex-1 bg-primary hover:bg-primary-hover"
                      onClick={() => setStep("payment")}
                    >
                      {t("web.provider.portal.checkoutDialog.continueToPayment")}
                      <ChevronRight className="w-4 h-4 ms-2" />
                    </Button>
                  </>
                ) : (
                  <>
                    <Button variant="outline" className="flex-1" onClick={() => setStep("review")}>
                      {t("web.provider.portal.checkoutDialog.back")}
                    </Button>
                    <Button
                      className="flex-1 bg-primary hover:bg-primary-hover"
                      onClick={handleComplete}
                      disabled={isProcessing}
                    >
                      {isProcessing ? (
                        <>
                          <span className="animate-spin me-2">⏳</span>
                          {t("web.provider.portal.checkoutDialog.processing")}
                        </>
                      ) : (
                        <>
                          <CreditCard className="w-4 h-4 me-2" />
                          {t("web.provider.portal.checkoutDialog.payAmount", { amount: formatCurrency(calculations.total) })}
                        </>
                      )}
                    </Button>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
    {checkoutData && cardMachineCollectEnabled ? (
      <CardMachineCollectDialog
        open={cardMachineOpen}
        onOpenChange={handleCardMachineOpenChange}
        amount={terminalCharge?.amount ?? calculations.total}
        autoStart
        tipAmount={terminalCharge?.tip ?? calculations.tip}
        tipIncludedInAmount={false}
        entity={{
          entityType: "booking",
          entityId: checkoutData.appointment_id,
          bookingId: checkoutData.appointment_id,
          bookingLocationId,
        }}
        onSuccess={(info) => void handleCardMachineSuccess(info)}
      />
    ) : null}
    </>
  );
}
