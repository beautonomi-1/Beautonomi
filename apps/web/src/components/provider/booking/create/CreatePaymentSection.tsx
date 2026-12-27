"use client";

import { useEffect, useMemo } from "react";
import Link from "next/link";
import {
  Banknote,
  CreditCard,
  Link2,
  Smartphone,
  Clock,
  Wallet,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { usePaycloudCollectReady } from "@/hooks/usePaycloudCollectReady";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { manualCardCollectOptionLabel, percentOf } from "@beautonomi/utils";
import {
  resolveCreatePaymentPlan,
  type CollectHow,
  type DueBeforeVisit,
  terminalMethodFromPaymentMethod,
} from "@beautonomi/provider-booking";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import { BookingSectionCard, BookingSectionLabel } from "../ui";
import { useTranslation } from "@beautonomi/i18n";

export type CreatePaymentMethod =
  | "pay_later"
  | "cash"
  | "card"
  | "payment_link"
  | "yoco_pos"
  | "paycloud_terminal"
  | "paystack_terminal";

interface CreatePaymentSectionProps {
  dueBeforeVisit: DueBeforeVisit;
  onDueBeforeVisitChange: (due: DueBeforeVisit) => void;
  collectHow: CollectHow | null;
  onCollectHowChange: (how: CollectHow | null) => void;
  paymentMethod: CreatePaymentMethod;
  onPaymentMethodChange: (method: CreatePaymentMethod) => void;
  sendNotification: boolean;
  onSendNotificationChange: (value: boolean) => void;
  depositPercentage?: number;
  onDepositPercentageChange?: (value: number) => void;
  customDepositAmount?: string;
  onCustomDepositAmountChange?: (value: string) => void;
  showDeposit?: boolean;
  depositPolicyRequired?: boolean;
  totalAmount?: number;
  holdUntilLabel?: string | null;
  isRecurring?: boolean;
  isWalkIn?: boolean;
  paymentLinkBlockedReason?: string | null;
}

export function CreatePaymentSection({
  dueBeforeVisit,
  onDueBeforeVisitChange,
  collectHow,
  onCollectHowChange,
  paymentMethod,
  onPaymentMethodChange,
  sendNotification,
  onSendNotificationChange,
  depositPercentage = 50,
  onDepositPercentageChange,
  customDepositAmount = "",
  onCustomDepositAmountChange,
  showDeposit = true,
  depositPolicyRequired = false,
  totalAmount = 0,
  holdUntilLabel,
  isRecurring = false,
  isWalkIn = false,
  paymentLinkBlockedReason,
}: CreatePaymentSectionProps) {
  const { t } = useTranslation();
  const { currency, format: formatMoney } = useProviderMoneyFormat();
  const yocoEnabled = useFeatureFlag(FEATURE_FLAG_KEYS.PAYMENT_YOCO);
  const paycloudEnabled = useFeatureFlag(FEATURE_FLAG_KEYS.PAYMENT_PAYCLOUD);
  const paystackEnabled = useFeatureFlag(FEATURE_FLAG_KEYS.PAYMENT_PAYSTACK_VIRTUAL_TERMINAL);
  const paymentLinkEnabled = useFeatureFlag("payment_link");
  const manualCardEnabled = useFeatureFlag(FEATURE_FLAG_KEYS.PAYMENT_MANUAL_CARD);
  const { ready: paycloudReady, blockers } = usePaycloudCollectReady();

  const depositFromPercent =
    dueBeforeVisit === "deposit" && totalAmount > 0
      ? percentOf(totalAmount, depositPercentage, currency)
      : 0;
  const depositAmount = (() => {
    if (dueBeforeVisit !== "deposit" || totalAmount <= 0) return 0;
    const custom = Number(customDepositAmount);
    if (Number.isFinite(custom) && custom > 0) {
      return Math.min(custom, totalAmount);
    }
    return depositFromPercent;
  })();

  const terminalMethod = useMemo(() => {
    if (paycloudEnabled && paycloudReady) return "paycloud_terminal" as const;
    if (yocoEnabled) return "yoco_pos" as const;
    if (paystackEnabled) return "paystack_terminal" as const;
    return null;
  }, [paycloudEnabled, paycloudReady, yocoEnabled, paystackEnabled]);

  const plan = resolveCreatePaymentPlan({
    due: dueBeforeVisit,
    how: collectHow,
    total: totalAmount,
    depositAmount,
    terminalMethod,
    canHold: !isRecurring && !isWalkIn && Boolean(showDeposit),
    currency,
  });

  useEffect(() => {
    const mapped = plan.paymentMethod as CreatePaymentMethod;
    if (mapped && mapped !== paymentMethod) {
      onPaymentMethodChange(mapped);
    }
  }, [plan.paymentMethod, onPaymentMethodChange, paymentMethod]);

  const collectOptions: { id: CollectHow; label: string; icon: typeof Link2; disabled?: boolean; hint?: string }[] =
    useMemo(() => {
      const opts: typeof collectOptions = [];
      const linkOk = paymentLinkEnabled && !paymentLinkBlockedReason;
      opts.push({
        id: "link",
        label: t("web.provider.bookings.createPayment.sendLink"),
        icon: Link2,
        disabled: !linkOk,
        hint: paymentLinkBlockedReason ?? undefined,
      });
      if (yocoEnabled || (paycloudEnabled && paycloudReady) || paystackEnabled) {
        opts.push({
          id: "card_machine",
          label: t("web.provider.bookings.createPayment.cardMachine"),
          icon: CreditCard,
        });
      }
      opts.push(
        { id: "received_cash", label: t("web.provider.bookings.createPayment.cash"), icon: Banknote },
      );
      if (manualCardEnabled) {
        opts.push({
          id: "received_card",
          label: manualCardCollectOptionLabel(),
          icon: CreditCard,
        });
      }
      return opts;
    }, [
      t,
      paymentLinkEnabled,
      paymentLinkBlockedReason,
      yocoEnabled,
      paycloudEnabled,
      paycloudReady,
      paystackEnabled,
      manualCardEnabled,
    ]);

  useEffect(() => {
    if (dueBeforeVisit === "nothing") return;
    if (!collectHow && collectOptions.length > 0) {
      const first = collectOptions.find((o) => !o.disabled) ?? collectOptions[0];
      onCollectHowChange(first.id);
    }
  }, [collectHow, collectOptions, dueBeforeVisit, onCollectHowChange]);

  useEffect(() => {
    if (isRecurring && dueBeforeVisit === "deposit") {
      onDueBeforeVisitChange("full");
    }
  }, [isRecurring, dueBeforeVisit, onDueBeforeVisitChange]);

  return (
    <BookingSectionCard>
      <BookingSectionLabel className="mb-3">
        {t("web.provider.bookings.createPayment.sectionTitle")}
      </BookingSectionLabel>
      <div className="space-y-4">
        <div>
          <p className="text-xs font-medium text-gray-600 mb-2">
            {t("web.provider.bookings.createPayment.dueBeforeVisit")}
          </p>
          <div className="flex flex-wrap gap-2">
            {(
              [
                { id: "nothing" as const, label: t("web.provider.bookings.createPayment.dueNothing") },
                { id: "deposit" as const, label: t("web.provider.bookings.createPayment.dueDeposit"), hidden: !showDeposit },
                { id: "full" as const, label: t("web.provider.bookings.createPayment.dueFull") },
              ] as const
            )
              .filter((opt) => !("hidden" in opt && opt.hidden))
              .map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRecurring && opt.id === "deposit"}
                  onClick={() => {
                    onDueBeforeVisitChange(opt.id);
                    if (opt.id === "nothing") onCollectHowChange(null);
                  }}
                  className={cn(
                    "rounded-full border px-3 py-2 text-xs font-semibold touch-manipulation min-h-[40px]",
                    dueBeforeVisit === opt.id
                      ? "bg-gray-900 border-gray-900 text-white"
                      : "border-gray-200 bg-white text-gray-700 hover:border-gray-300",
                    isRecurring && opt.id === "deposit" && "opacity-50",
                  )}
                >
                  {opt.label}
                </button>
              ))}
          </div>
          {isRecurring ? (
            <p className="mt-2 text-xs text-gray-500">
              {t("web.provider.bookings.createPayment.recurringNoDeposit")}
            </p>
          ) : null}
          {depositPolicyRequired ? (
            <p className="mt-2 text-xs text-gray-600">
              {t("web.provider.bookings.createPayment.depositPolicyHint", {
                percent: depositPercentage,
              })}
            </p>
          ) : null}
        </div>

        {dueBeforeVisit === "deposit" && showDeposit ? (
          <div className="space-y-2 rounded-xl border border-gray-100 bg-gray-50 p-3">
            <p className="text-xs font-medium text-gray-600">
              {t("web.provider.bookings.createPayment.depositAmount")}
            </p>
            <div className="flex gap-2 flex-wrap">
              {[20, 30, 50].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => onDepositPercentageChange?.(pct)}
                  className={cn(
                    "rounded-lg border px-3 py-1.5 text-xs font-semibold",
                    depositPercentage === pct && !customDepositAmount
                      ? "bg-gray-900 border-gray-900 text-white"
                      : "border-gray-200 bg-white text-gray-700",
                  )}
                >
                  {pct}%
                </button>
              ))}
            </div>
            {onCustomDepositAmountChange ? (
              <Input
                value={customDepositAmount}
                onChange={(e) => onCustomDepositAmountChange(e.target.value)}
                placeholder={t("web.provider.bookings.createPayment.customDepositPlaceholder")}
                className="rounded-xl min-h-[40px]"
                inputMode="decimal"
              />
            ) : null}
          </div>
        ) : null}

        {dueBeforeVisit !== "nothing" ? (
          <div>
            <p className="text-xs font-medium text-gray-600 mb-2">
              {t("web.provider.bookings.createPayment.howWillTheyPay")}
            </p>
            <div className="flex flex-wrap gap-2">
              {collectOptions.map(({ id, label, icon: Icon, disabled, hint }) => (
                <button
                  key={id}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    onCollectHowChange(id);
                    if (id === "card_machine" && terminalMethod) {
                      onPaymentMethodChange(terminalMethod);
                    }
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-3 py-2 text-xs font-semibold touch-manipulation min-h-[40px]",
                    collectHow === id
                      ? "bg-gray-900 border-gray-900 text-white"
                      : "border-gray-200 bg-white text-gray-700 hover:border-gray-300",
                    disabled && "opacity-50",
                  )}
                  title={hint}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>
            {paymentLinkBlockedReason && collectHow === "link" ? (
              <p className="mt-2 text-xs text-amber-800">{paymentLinkBlockedReason}</p>
            ) : null}
          </div>
        ) : null}

        {paycloudEnabled && !paycloudReady && collectHow === "card_machine" ? (
          <p className="text-xs text-amber-800">
            {t("web.provider.bookings.createPayment.paycloudNotReady")}{" "}
            <Link
              href={blockers[0]?.href ?? "/provider/settings/sales/card-machines"}
              className="font-semibold underline"
            >
              {t("web.provider.bookings.createPayment.setUpCardMachine")}
            </Link>
          </p>
        ) : null}

        {dueBeforeVisit !== "nothing" && plan.dueNow > 0 ? (
          <p className="text-sm text-gray-800">
            {t("web.provider.bookings.createPayment.dueNowAtVisit", {
              now: formatMoney(plan.dueNow),
              later: formatMoney(plan.dueAtVisit),
            })}
          </p>
        ) : null}
        {plan.holdUntilDeposit && holdUntilLabel ? (
          <p className="text-xs text-amber-800">
            {t("web.provider.bookings.createPayment.heldUntil", { until: holdUntilLabel })}
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-3 pt-1 border-t">
          <div>
            <p className="text-sm font-medium text-gray-900">
              {t("web.provider.bookings.createPayment.notifyClient")}
            </p>
            <p className="text-xs text-gray-500">{t("web.provider.bookings.createPayment.notifyHint")}</p>
          </div>
          <Switch checked={sendNotification} onCheckedChange={onSendNotificationChange} />
        </div>
      </div>
    </BookingSectionCard>
  );
}

export function deriveDueBeforeVisit(collectDeposit: boolean): DueBeforeVisit {
  return collectDeposit ? "deposit" : "nothing";
}

export { terminalMethodFromPaymentMethod };