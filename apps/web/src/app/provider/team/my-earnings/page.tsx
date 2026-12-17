"use client";

import { addMoney } from "@beautonomi/utils";

import { useTranslation } from "@beautonomi/i18n";
import React, { useState, useEffect } from "react";
import { PageHeader } from "@/components/provider/PageHeader";
import { SectionCard } from "@/components/provider/SectionCard";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { DollarSign, ChevronDown, ChevronUp } from "lucide-react";
import { format } from "date-fns";
import { payPeriodCalendarDate } from "@/lib/payroll/pay-period-presets";
import { toast } from "sonner";
import { fetcher } from "@/lib/http/fetcher";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import { openPayRunPayslip } from "@/lib/payroll/open-payslip";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";

type LiveTotals = { total: number; commission: number; tips: number; adjustments?: number };

interface PayStub {
  item_id?: string;
  pay_run_id: string;
  pay_period_start: string;
  pay_period_end: string;
  status: string;
  created_at: string;
  gross_pay: number;
  commission_amount: number;
  hourly_amount: number;
  salary_amount: number;
  tips_amount: number;
  manual_deductions: number;
  tax_deduction: number;
  uif_contribution: number;
  net_pay: number;
  notes?: string;
  commission_clawback?: number;
  carry_forward_in?: number;
  carry_forward_out?: number;
}

export default function MyEarningsPage() {
  const { t } = useTranslation();
  const { provider, isLoading: portalLoading } = useProviderPortal();
  const isFreelancer = provider?.business_type === "freelancer";
  const { format: fmtMoney } = useProviderMoneyFormat();
  const [payStubs, setPayStubs] = useState<PayStub[]>([]);
  const [live, setLive] = useState<Record<string, LiveTotals> | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (portalLoading) return;
    if (isFreelancer) {
      setIsLoading(false);
      return;
    }
    void loadEarnings();
  }, [portalLoading, isFreelancer]);

  const loadEarnings = async () => {
    try {
      setIsLoading(true);
      const response = await fetcher.get<{
        data?: {
          pay_stubs?: PayStub[];
          live?: Record<string, LiveTotals>;
        };
      }>("/api/provider/pay-runs/my-earnings");
      const payload = response.data;
      setPayStubs(Array.isArray(payload?.pay_stubs) ? payload.pay_stubs : []);
      setLive(payload?.live ?? null);
    } catch (err) {
      console.error("Failed to load earnings:", err);
      toast.error(t("web.provider.pages.team/my-earnings.failedToLoad"));
      setPayStubs([]);
    } finally {
      setIsLoading(false);
    }
  };

  const statusColor = (s: string) => {
    if (s === "draft") return "bg-amber-100 text-amber-800";
    if (s === "approved") return "bg-blue-100 text-blue-800";
    if (s === "paid") return "bg-green-100 text-green-800";
    return "bg-gray-100 text-gray-800";
  };

  if (isFreelancer) {
    return (
      <div className="w-full max-w-full space-y-4 sm:space-y-6">
        <PageHeader
          title={t("web.provider.sidebar.items.myEarnings")}
          subtitle={t("web.provider.pages.team/my-earnings.freelancerSubtitle")}
        />
        <SectionCard className="p-8">
          <p className="text-sm text-gray-600 mb-4">
            {t("web.provider.pages.team/my-earnings.freelancerBody")}
          </p>
          <Link href="/provider/settings/upgrade-to-salon" className="text-sm font-medium text-primary hover:underline">
            {t("web.provider.teamMembers.upgradeToSalonLink")}
          </Link>
        </SectionCard>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-4">
        <PageHeader title={t("web.provider.sidebar.items.myEarnings")} subtitle={t("web.provider.pages.team/my-earnings.subtitleShort")} />
        <SectionCard>
          <Skeleton className="h-48 w-full" />
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="w-full max-w-full space-y-4 sm:space-y-6">
      <PageHeader
        title={t("web.provider.sidebar.items.myEarnings")}
        subtitle={t("web.provider.pages.team/my-earnings.subtitle")}
        breadcrumbs={[
          { label: t("web.provider.sidebar.items.team"), href: "/provider/team/members" },
          { label: t("web.provider.sidebar.items.myEarnings") },
        ]}
      />

      {live ? (
        <SectionCard className="p-4">
          <p className="text-sm font-semibold text-gray-900 mb-3">{t("web.provider.pages.team/my-earnings.liveEarnings")}</p>
          <div className="grid grid-cols-3 gap-3 text-sm">
            {(["today", "week", "month"] as const).map((key) => (
              <div key={key}>
                <p className="text-xs uppercase text-gray-500">{t(`web.provider.pages.team/my-earnings.period${key.charAt(0).toUpperCase()}${key.slice(1)}`)}</p>
                <p className="font-medium">{fmtMoney(Number(live[key]?.total ?? 0))}</p>
                <p className="text-xs text-gray-500">
                  {t("web.provider.pages.team/my-earnings.commissionTips", { commission: fmtMoney(Number(live[key]?.commission ?? 0)), tips: fmtMoney(Number(live[key]?.tips ?? 0)) })}
                  {Number(live[key]?.adjustments ?? 0) !== 0
                    ? ` · ${t("web.provider.pages.team/my-earnings.adjustments", { amount: fmtMoney(Number(live[key]?.adjustments ?? 0))})}`
                    : ""}
                </p>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-gray-500">
            {t("web.provider.pages.team/my-earnings.liveBasis")}
          </p>
        </SectionCard>
      ) : null}

      {payStubs.length === 0 ? (
        <SectionCard className="p-8 text-center">
          <DollarSign className="w-12 h-12 text-gray-400 mx-auto mb-4" />
          <h3 className="font-medium text-gray-900 mb-2">{t("web.provider.pages.team/my-earnings.noPayStubs")}</h3>
          <p className="text-sm text-gray-600">{t("web.provider.pages.team/my-earnings.noPayStubsHint")}</p>
        </SectionCard>
      ) : (
        <div className="space-y-3">
          {payStubs.map((stub) => {
            const isExpanded = expandedId === stub.pay_run_id;
            return (
              <SectionCard key={stub.pay_run_id} className="overflow-hidden">
                <button
                  onClick={() => setExpandedId(isExpanded ? null : stub.pay_run_id)}
                  className="w-full flex items-center justify-between py-2 text-start"
                >
                  <div className="flex items-center gap-3">
                    <div>
                      <p className="font-medium">
                        {format(payPeriodCalendarDate(stub.pay_period_start), "MMM d")} – {format(payPeriodCalendarDate(stub.pay_period_end), "MMM d, yyyy")}
                      </p>
                      <p className="text-xs text-gray-500">{t("web.provider.pages.team/my-earnings.netLabel", { amount: fmtMoney(Number(stub.net_pay)) })}</p>
                    </div>
                    <Badge className={statusColor(stub.status)}>{stub.status}</Badge>
                  </div>
                  {isExpanded ? (
                    <ChevronUp className="w-5 h-5 text-gray-500" />
                  ) : (
                    <ChevronDown className="w-5 h-5 text-gray-500" />
                  )}
                </button>
                {isExpanded && (
                  <div className="pt-4 mt-2 border-t space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span className="text-gray-600">{t("web.provider.pages.team/payroll/[id].csvGrossPay")}</span>
                      <span>{fmtMoney(Number(stub.gross_pay))}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-600">{t("web.provider.pages.team/payroll/[id].commission")}</span>
                      <span>{fmtMoney(Number(stub.commission_amount))}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-600">{t("web.provider.pages.team/payroll/[id].hourly")}</span>
                      <span>{fmtMoney(Number(stub.hourly_amount))}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-600">{t("web.provider.pages.team/payroll/[id].salary")}</span>
                      <span>{fmtMoney(Number(stub.salary_amount))}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-600">{t("web.provider.pages.team/payroll/[id].tips")}</span>
                      <span>{fmtMoney(Number(stub.tips_amount))}</span>
                    </div>
                    {Number(stub.commission_clawback) !== 0 ? (
                      <div className="flex justify-between text-red-600">
                        <span>{t("web.provider.pages.team/my-earnings.clawback")}</span>
                        <span>{fmtMoney(Number(stub.commission_clawback))}</span>
                      </div>
                    ) : null}
                    {Number(stub.carry_forward_out) !== 0 ? (
                      <div className="flex justify-between">
                        <span className="text-gray-600">{t("web.provider.pages.team/my-earnings.carryForwardOut")}</span>
                        <span>{fmtMoney(Math.abs(Number(stub.carry_forward_out)))}</span>
                      </div>
                    ) : null}
                    <div className="flex justify-between text-red-600">
                      <span>{t("web.provider.pages.team/my-earnings.totalDeductions")}</span>
                      <span>
                        -{fmtMoney(
                          [stub.manual_deductions, stub.tax_deduction, stub.uif_contribution, stub.carry_forward_in].reduce(
                            (sum, amount) => addMoney(sum, Number(amount || 0)),
                            0,
                          ),
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between font-semibold pt-2 border-t">
                      <span>{t("web.provider.pages.team/payroll/[id].csvNetPay")}</span>
                      <span>{fmtMoney(Number(stub.net_pay))}</span>
                    </div>
                    {stub.notes ? <p className="text-xs text-gray-500">{stub.notes}</p> : null}
                    {stub.item_id && stub.status !== "draft" ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void openPayRunPayslip(stub.item_id!).catch(() => {
                            toast.error(
                              t("web.provider.pages.team/my-earnings.payslipUnavailable"),
                            );
                          });
                        }}
                      >
                        {t("web.provider.pages.team/my-earnings.payslip")}
                      </Button>
                    ) : null}
                  </div>
                )}
              </SectionCard>
            );
          })}
        </div>
      )}
    </div>
  );
}
