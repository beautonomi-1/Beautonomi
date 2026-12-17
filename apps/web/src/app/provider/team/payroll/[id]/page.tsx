"use client";

import { useTranslation } from "@beautonomi/i18n";

import React, { useState, useEffect, useMemo, useCallback } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { usePermissions } from "@/hooks/usePermissions";
import { PageHeader } from "@/components/provider/PageHeader";
import { SectionCard } from "@/components/provider/SectionCard";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { ArrowLeft, Check, DollarSign, Loader2, Download, Save } from "lucide-react";
import { format } from "date-fns";
import { payPeriodCalendarDate } from "@/lib/payroll/pay-period-presets";
import { toast } from "sonner";
import { fetcher } from "@/lib/http/fetcher";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import { addMoney, roundCurrency } from "@beautonomi/utils";
import { computeNetPay, type NetPayResult } from "@/lib/payroll/net-pay";
import { downloadPayRunEmp201, openPayRunPayslip } from "@/lib/payroll/open-payslip";

interface PayRunItem {
  id: string;
  staff_id: string;
  staff_name: string;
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

type ComplianceWarningRow = {
  staffId: string;
  warnings: { code: string; message: string; suggestedTopUp?: number }[];
};

interface PayRunDetail {
  id: string;
  pay_period_start: string;
  pay_period_end: string;
  status: string;
  created_at: string;
  approved_at?: string;
  items: PayRunItem[];
}

/** Payroll can calculate PAYE and UIF. A draft still lets the owner override those amounts. */
function ManualEntryHint() {
  const { t } = useTranslation();
  return (
    <Badge variant="secondary" className="ms-1 align-middle text-[10px] font-normal normal-case">
      {t("web.provider.pages.team/payroll/[id].manual")}
    </Badge>
  );
}

function parseMoney(s: string): number {
  const n = parseFloat(String(s).replace(",", ".").trim());
  return Number.isFinite(n) ? Math.max(0, roundCurrency(n)) : 0;
}

type LineEdit = {
  manual_deductions: string;
  tax_deduction: string;
  uif_contribution: string;
  notes: string;
};

function withLinePatch(current: LineEdit | undefined, item: PayRunItem, patch: Partial<LineEdit>): LineEdit {
  return {
    manual_deductions: patch.manual_deductions ?? current?.manual_deductions ?? String(Number(item.manual_deductions ?? 0)),
    tax_deduction: patch.tax_deduction ?? current?.tax_deduction ?? String(Number(item.tax_deduction ?? 0)),
    uif_contribution: patch.uif_contribution ?? current?.uif_contribution ?? String(Number(item.uif_contribution ?? 0)),
    notes: patch.notes ?? current?.notes ?? item.notes ?? "",
  };
}

function previewPay(item: PayRunItem, edit?: Partial<LineEdit>): NetPayResult {
  const carryIn = Number(item.carry_forward_in ?? 0);
  return computeNetPay({
    grossPay: Number(item.gross_pay || 0),
    manualDeductions: parseMoney(edit?.manual_deductions ?? String(item.manual_deductions ?? 0)),
    taxDeduction: parseMoney(edit?.tax_deduction ?? String(item.tax_deduction ?? 0)),
    uifContribution: parseMoney(edit?.uif_contribution ?? String(item.uif_contribution ?? 0)),
    carryForwardBalance: carryIn > 0 ? -carryIn : undefined,
  });
}

export default function PayrollDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { format: fmt } = useProviderMoneyFormat();
  const { t } = useTranslation();
  const { hasPermission, isOwner } = usePermissions();
  const canManagePayroll = isOwner || hasPermission("manage_payroll");
  const id = params?.id as string;
  const [payRun, setPayRun] = useState<PayRunDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isApproving, setIsApproving] = useState(false);
  const [isMarkingPaid, setIsMarkingPaid] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [lineEdits, setLineEdits] = useState<Record<string, LineEdit>>({});
  const [complianceWarnings, setComplianceWarnings] = useState<ComplianceWarningRow[]>([]);

  const loadPayRun = useCallback(async () => {
    if (!id) return;
    try {
      setIsLoading(true);
      const response = await fetcher.get<{ data: PayRunDetail }>(`/api/provider/pay-runs/${id}`, {
        staleTimeMs: 0,
      });
      const payload = response as { data?: PayRunDetail };
      setPayRun(payload?.data ?? null);
    } catch (err) {
      console.error("Failed to load pay run:", err);
      toast.error(t("web.provider.pages.team/payroll/[id].failedToLoadPayRun"));
    } finally {
      setIsLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (id) loadPayRun();
  }, [id, loadPayRun]);

  useEffect(() => {
    if (!id || !canManagePayroll || payRun?.status !== "draft") {
      setComplianceWarnings([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetcher.get<{ data?: { warnings?: ComplianceWarningRow[] } }>(
          `/api/provider/pay-runs/${id}/compliance-warnings`,
        );
        if (!cancelled) setComplianceWarnings(res.data?.warnings ?? []);
      } catch {
        if (!cancelled) setComplianceWarnings([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, canManagePayroll, payRun?.status]);

  useEffect(() => {
    if (!payRun?.items?.length) {
      setLineEdits({});
      return;
    }
    const next: Record<string, LineEdit> = {};
    for (const i of payRun.items) {
      next[i.id] = withLinePatch(undefined, i, {});
    }
    setLineEdits(next);
  }, [payRun]);

  const canEditDraft = payRun?.status === "draft" && canManagePayroll;

  const handleApprove = async () => {
    try {
      setIsApproving(true);
      await fetcher.post(`/api/provider/pay-runs/${id}/approve`, {});
      toast.success(t("web.provider.pages.team/payroll/[id].payRunApproved"));
      loadPayRun();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t("web.provider.pages.team/payroll/[id].failedToApprove"));
    } finally {
      setIsApproving(false);
    }
  };

  const handleMarkPaid = async () => {
    try {
      setIsMarkingPaid(true);
      await fetcher.post(`/api/provider/pay-runs/${id}/mark-paid`, {});
      toast.success(t("web.provider.pages.team/payroll/[id].payRunMarkedAsPaid"));
      loadPayRun();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t("web.provider.pages.team/payroll/[id].failedToMarkAsPaid"));
    } finally {
      setIsMarkingPaid(false);
    }
  };

  const handleSaveDraftLines = async () => {
    if (!payRun || payRun.status !== "draft" || !canManagePayroll) return;
    try {
      setIsSavingDraft(true);
      const items = payRun.items.map((i) => ({
        item_id: i.id,
        manual_deductions: parseMoney(lineEdits[i.id]?.manual_deductions ?? "0"),
        tax_deduction: parseMoney(lineEdits[i.id]?.tax_deduction ?? String(i.tax_deduction ?? 0)),
        uif_contribution: parseMoney(lineEdits[i.id]?.uif_contribution ?? String(i.uif_contribution ?? 0)),
        notes: lineEdits[i.id]?.notes ?? "",
      }));
      await fetcher.patch(`/api/provider/pay-runs/${id}`, { items });
      toast.success(t("web.provider.pages.team/payroll/[id].draftLineItemsSaved"));
      await loadPayRun();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t("web.provider.pages.team/payroll/[id].failedToSaveLineItems"));
    } finally {
      setIsSavingDraft(false);
    }
  };

  const statusColor = (s: string) => {
    if (s === "draft") return "bg-amber-100 text-amber-800";
    if (s === "approved") return "bg-blue-100 text-blue-800";
    if (s === "paid") return "bg-green-100 text-green-800";
    return "bg-gray-100 text-gray-800";
  };

  const totalGross = payRun?.items?.reduce((s, i) => addMoney(s, Number(i.gross_pay || 0)), 0) ?? 0;

  const totalNet = useMemo(() => {
    if (!payRun?.items?.length) return 0;
    if (canEditDraft) {
      return payRun.items.reduce((s, i) => addMoney(s, previewPay(i, lineEdits[i.id]).netPay), 0);
    }
    return payRun.items.reduce((s, i) => addMoney(s, Number(i.net_pay || 0)), 0);
  }, [payRun, canEditDraft, lineEdits]);

  const handleExportCSV = () => {
    if (!payRun) return;
    const headers = [
      t("web.provider.pages.team/payroll/[id].csvStaff"),
      t("web.provider.pages.team/payroll/[id].csvGrossPay"),
      t("web.provider.pages.team/payroll/[id].csvCommission"),
      t("web.provider.pages.team/payroll/[id].csvHourly"),
      t("web.provider.pages.team/payroll/[id].csvSalary"),
      t("web.provider.pages.team/payroll/[id].csvTips"),
      t("web.provider.pages.team/payroll/[id].csvClawback"),
      t("web.provider.pages.team/payroll/[id].csvCarryForwardIn"),
      t("web.provider.pages.team/payroll/[id].csvCarryForwardOut"),
      t("web.provider.pages.team/payroll/[id].csvManualDeductions"),
      t("web.provider.pages.team/payroll/[id].csvTax"),
      t("web.provider.pages.team/payroll/[id].csvUif"),
      t("web.provider.pages.team/payroll/[id].csvNetPay"),
      t("web.provider.pages.team/payroll/[id].csvNotes"),
    ];
    const rows = (payRun.items || []).map((i) => {
      const edit = canEditDraft ? lineEdits[i.id] : undefined;
      const preview = canEditDraft ? previewPay(i, edit) : null;
      const carryOut = preview
        ? preview.nextCarryForward !== 0
          ? Math.abs(preview.nextCarryForward)
          : 0
        : Math.abs(Number(i.carry_forward_out || 0));
      return [
        i.staff_name,
        Number(i.gross_pay || 0).toFixed(2),
        Number(i.commission_amount || 0).toFixed(2),
        Number(i.hourly_amount || 0).toFixed(2),
        Number(i.salary_amount || 0).toFixed(2),
        Number(i.tips_amount || 0).toFixed(2),
        Number(i.commission_clawback || 0).toFixed(2),
        Number(i.carry_forward_in || 0).toFixed(2),
        carryOut.toFixed(2),
        parseMoney(edit?.manual_deductions ?? String(i.manual_deductions ?? 0)).toFixed(2),
        parseMoney(edit?.tax_deduction ?? String(i.tax_deduction ?? 0)).toFixed(2),
        parseMoney(edit?.uif_contribution ?? String(i.uif_contribution ?? 0)).toFixed(2),
        (preview ? preview.netPay : Number(i.net_pay || 0)).toFixed(2),
        (edit?.notes ?? i.notes ?? "").replace(/"/g, '""'),
      ];
    });
    const csv = [headers.join(","), ...rows.map((r) => r.map((c) => `"${c}"`).join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pay-run-${payRun.pay_period_start}-${payRun.pay_period_end}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (isLoading || !payRun) {
    return (
      <div className="space-y-4">
        <PageHeader title={t("web.provider.pages.team/payroll/[id].payRun")} />
        <SectionCard>
          <Skeleton className="h-64 w-full" />
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="w-full max-w-full space-y-4 sm:space-y-6">
      <PageHeader
        title={t("web.provider.pages.team/payroll/[id].payRunTitle", { range: `${format(payPeriodCalendarDate(payRun.pay_period_start), "MMM d")} – ${format(payPeriodCalendarDate(payRun.pay_period_end), "MMM d, yyyy")}` })}
        subtitle={
          canManagePayroll
            ? t("web.provider.pages.team/payroll/[id].statusLabel", { status: payRun.status })
            : t("web.provider.pages.team/payroll/[id].statusViewOnly", { status: payRun.status })
        }
        breadcrumbs={[
          { label: t("web.provider.sidebar.sections.team"), href: "/provider/team/members" },
          { label: t("web.provider.sidebar.items.payroll"), href: "/provider/team/payroll" },
          { label: t("web.provider.pages.team/payroll/[id].payRun") },
        ]}
      />

      <div className="flex flex-wrap gap-2 items-center">
        <Button variant="outline" onClick={() => router.push("/provider/team/payroll")}>
          <ArrowLeft className="w-4 h-4 me-2" />
          {t("common.back")}
        </Button>
        <Badge className={statusColor(payRun.status)}>{payRun.status}</Badge>
        {payRun.status === "draft" && canManagePayroll && (
          <Button onClick={handleApprove} disabled={isApproving} className="bg-blue-600 hover:bg-blue-700">
            {isApproving ? <Loader2 className="w-4 h-4 animate-spin me-2" /> : <Check className="w-4 h-4 me-2" />}
            {t("web.provider.pages.team/payroll/[id].approve")}
          </Button>
        )}
        {payRun.status === "approved" && canManagePayroll && (
          <Button onClick={handleMarkPaid} disabled={isMarkingPaid} className="bg-green-600 hover:bg-green-700">
            {isMarkingPaid ? <Loader2 className="w-4 h-4 animate-spin me-2" /> : <DollarSign className="w-4 h-4 me-2" />}
            {t("web.provider.pages.team/payroll/[id].markAsPaid")}
          </Button>
        )}
        {canEditDraft && (
          <Button variant="secondary" onClick={handleSaveDraftLines} disabled={isSavingDraft}>
            {isSavingDraft ? <Loader2 className="w-4 h-4 animate-spin me-2" /> : <Save className="w-4 h-4 me-2" />}
            {t("web.provider.pages.team/payroll/[id].saveDraftLineItems")}
          </Button>
        )}
        <Button variant="outline" onClick={handleExportCSV}>
          <Download className="w-4 h-4 me-2" />
          {t("web.provider.common.exportCsv")}
        </Button>
        {payRun.status !== "draft" && canManagePayroll ? (
          <Button
            variant="outline"
            onClick={() => {
              void downloadPayRunEmp201(
                payRun.id,
                `${payRun.pay_period_start}-${payRun.pay_period_end}`,
              ).catch(() => {
                toast.error(
                  t("web.provider.pages.team/payroll/[id].emp201Unavailable"),
                );
              });
            }}
          >
            {t("web.provider.pages.team/payroll/[id].emp201")}
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-gray-600">
        {canManagePayroll ? (
          <>
            {payRun.status === "draft"
              ? t("web.provider.pages.team/payroll/[id].draftNext")
              : payRun.status === "approved"
                ? t("web.provider.pages.team/payroll/[id].approvedNext")
                : t("web.provider.pages.team/payroll/[id].paidNext")}{" "}
            <Link href="/provider/settings/team/commissions" className="font-medium text-primary hover:underline">
              {t("web.provider.pages.team/payroll.howPeopleArePaid")}
            </Link>
          </>
        ) : (
          <>
            {t("web.provider.pages.team/payroll/[id].ownLineOnly")}{" "}
            <Link href="/provider/team/my-earnings" className="font-medium text-primary hover:underline">
              {t("web.provider.pages.team/payroll.myPayslips")}
            </Link>
          </>
        )}
      </p>

      {payRun.status === "draft" && canManagePayroll && complianceWarnings.length > 0 ? (
        <SectionCard className="border-amber-200 bg-amber-50/60">
          <h3 className="text-sm font-semibold text-amber-900 mb-2">
            {t("web.provider.pages.team/payroll/[id].complianceWarningsTitle")}
          </h3>
          <ul className="space-y-2 text-sm text-amber-950">
            {complianceWarnings.map((row) => {
              const name =
                payRun.items.find((i) => i.staff_id === row.staffId)?.staff_name ?? row.staffId;
              return row.warnings.map((w, idx) => (
                <li key={`${row.staffId}-${w.code}-${idx}`}>
                  <span className="font-medium">{name}:</span> {w.message}
                  {w.suggestedTopUp != null && w.suggestedTopUp > 0
                    ? ` (${t("web.provider.pages.team/payroll/[id].suggestedTopUp", { amount: fmt(w.suggestedTopUp) })})`
                    : null}
                </li>
              ));
            })}
          </ul>
        </SectionCard>
      ) : null}

      <SectionCard>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between mb-4">
          <h3 className="font-semibold">{t("web.provider.pages.team/payroll/[id].payRunItems")}</h3>
          <p className="text-sm text-gray-600 max-w-xl">
            {t("web.provider.pages.team/payroll/[id].vatPayeHint")}
            <ManualEntryHint /> {t("web.provider.pages.team/payroll/[id].useManualDeductionsPrefix")} <strong>{t("web.provider.pages.team/payroll/[id].manualDeductions")}</strong> {t("web.provider.pages.team/payroll/[id].forOtherWithholdings")}
          </p>
        </div>

        {/* Mobile */}
        <div className="md:hidden space-y-3">
          {(payRun.items || []).map((item) => {
            const edit = lineEdits[item.id];
            const manualStr = edit?.manual_deductions ?? String(item.manual_deductions ?? 0);
            const taxStr = edit?.tax_deduction ?? String(item.tax_deduction ?? 0);
            const uifStr = edit?.uif_contribution ?? String(item.uif_contribution ?? 0);
            const preview = previewPay(item, edit);
            const carryIn = Math.max(0, Number(item.carry_forward_in ?? 0));
            const carryOut = canEditDraft
              ? preview.nextCarryForward !== 0
                ? Math.abs(preview.nextCarryForward)
                : 0
              : Math.abs(Number(item.carry_forward_out ?? 0));
            const deductionsTotal = [parseMoney(manualStr), parseMoney(taxStr), parseMoney(uifStr), carryIn].reduce(
              (sum, amount) => addMoney(sum, amount),
              0,
            );
            const setField = (patch: Partial<LineEdit>) =>
              setLineEdits((prev) => ({
                ...prev,
                [item.id]: withLinePatch(prev[item.id], item, patch),
              }));
            return (
              <div key={item.id} className="rounded-lg border bg-white p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-gray-900">{item.staff_name}</p>
                  {payRun.status !== "draft" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        void openPayRunPayslip(item.id).catch(() => {
                          toast.error(
                            t("web.provider.pages.team/payroll/[id].payslipUnavailable"),
                          );
                        });
                      }}
                    >
                      {t("web.provider.pages.team/payroll/[id].payslip")}
                    </Button>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].commission")}</span>
                    <p className="text-gray-900">{fmt(Number(item.commission_amount || 0))}</p>
                  </div>
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].hourly")}</span>
                    <p className="text-gray-900">{fmt(Number(item.hourly_amount || 0))}</p>
                  </div>
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].salary")}</span>
                    <p className="text-gray-900">{fmt(Number(item.salary_amount || 0))}</p>
                  </div>
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].tips")}</span>
                    <p className="text-gray-900">{fmt(Number(item.tips_amount || 0))}</p>
                  </div>
                </div>
                {Number(item.commission_clawback) !== 0 ? (
                  <p className="text-sm text-red-600">
                    {t("web.provider.pages.team/payroll/[id].clawback")}: {fmt(Number(item.commission_clawback))}
                  </p>
                ) : null}
                {Number(item.carry_forward_in) !== 0 ? (
                  <p className="text-sm text-gray-700">
                    {t("web.provider.pages.team/payroll/[id].carryForwardIn")}: {fmt(Number(item.carry_forward_in))}
                  </p>
                ) : null}
                {carryOut !== 0 ? (
                  <p className="text-sm text-gray-700">
                    {t("web.provider.pages.team/payroll/[id].carryForwardOut")}: {fmt(carryOut)}
                  </p>
                ) : null}

                <div className="space-y-2 pt-2 border-t text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].manualDeductions")}</span>
                    {canEditDraft ? (
                      <Input
                        inputMode="decimal"
                        className="h-9 w-28 text-end"
                        value={manualStr}
                        onChange={(e) => setField({ manual_deductions: e.target.value })}
                      />
                    ) : (
                      <span className="text-gray-900">{fmt(parseMoney(manualStr))}</span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-4">
                    <div>
                      <span className="text-xs text-gray-500">
                        {t("web.provider.pages.team/payroll/[id].taxVatPaye")}
                        <ManualEntryHint />
                      </span>
                      {canEditDraft ? (
                        <Input
                          inputMode="decimal"
                          className="h-9 w-28 text-end"
                          value={taxStr}
                          onChange={(e) => setField({ tax_deduction: e.target.value })}
                        />
                      ) : (
                        <p className="text-gray-700">{fmt(parseMoney(taxStr))}</p>
                      )}
                    </div>
                    <div>
                      <span className="text-xs text-gray-500">
                        {t("web.provider.pages.team/payroll/[id].uif")}
                        <ManualEntryHint />
                      </span>
                      {canEditDraft ? (
                        <Input
                          inputMode="decimal"
                          className="h-9 w-28 text-end"
                          value={uifStr}
                          onChange={(e) => setField({ uif_contribution: e.target.value })}
                        />
                      ) : (
                        <p className="text-gray-700">{fmt(parseMoney(uifStr))}</p>
                      )}
                    </div>
                  </div>
                  {canEditDraft && (
                    <div>
                      <span className="text-xs text-gray-500 block mb-1">{t("web.provider.pages.team/payroll/[id].notes")}</span>
                      <Textarea
                        rows={2}
                        className="text-sm"
                        value={edit?.notes ?? ""}
                        onChange={(e) => setField({ notes: e.target.value })}
                      />
                    </div>
                  )}
                  {!canEditDraft && item.notes ? (
                    <div>
                      <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].notes")}</span>
                      <p className="text-gray-800 text-sm">{item.notes}</p>
                    </div>
                  ) : null}
                </div>

                <div className="flex items-center justify-between pt-2 border-t text-sm">
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].totalDeductions")}</span>
                    <p className="text-red-600">−{fmt(deductionsTotal)}</p>
                  </div>
                  <div className="text-end">
                    <span className="text-xs text-gray-500">{t("web.provider.pages.team/payroll/[id].netPay")}</span>
                    <p className="font-semibold text-gray-900">{fmt(canEditDraft ? preview.netPay : Number(item.net_pay || 0))}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Desktop */}
        <div className="hidden md:block overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("web.provider.pages.team/payroll/[id].staff")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].commission")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].hourly")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].salary")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].tips")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].manualDed")}</TableHead>
                <TableHead className="text-end whitespace-nowrap">
                  {t("web.provider.pages.team/payroll/[id].taxVatPaye")}
                  <ManualEntryHint />
                </TableHead>
                <TableHead className="text-end whitespace-nowrap">
                  {t("web.provider.pages.team/payroll/[id].uif")}
                  <ManualEntryHint />
                </TableHead>
                <TableHead>{t("web.provider.pages.team/payroll/[id].notes")}</TableHead>
                <TableHead className="text-end">{t("web.provider.pages.team/payroll/[id].netPay")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(payRun.items || []).map((item) => {
                const edit = lineEdits[item.id];
                const manualStr = edit?.manual_deductions ?? String(item.manual_deductions ?? 0);
                const taxStr = edit?.tax_deduction ?? String(item.tax_deduction ?? 0);
                const uifStr = edit?.uif_contribution ?? String(item.uif_contribution ?? 0);
                const preview = previewPay(item, edit);
                const carryOut = canEditDraft
                  ? preview.nextCarryForward !== 0
                    ? Math.abs(preview.nextCarryForward)
                    : 0
                  : Math.abs(Number(item.carry_forward_out ?? 0));
                const setField = (patch: Partial<LineEdit>) =>
                  setLineEdits((prev) => ({
                    ...prev,
                    [item.id]: withLinePatch(prev[item.id], item, patch),
                  }));
                return (
                  <TableRow key={item.id}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        <span>{item.staff_name}</span>
                        {payRun.status !== "draft" ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              void openPayRunPayslip(item.id).catch(() => {
                                toast.error(
                                  t("web.provider.pages.team/payroll/[id].payslipUnavailable"),
                                );
                              });
                            }}
                          >
                            {t("web.provider.pages.team/payroll/[id].payslip")}
                          </Button>
                        ) : null}
                      </div>
                      {Number(item.commission_clawback) !== 0 ? (
                        <p className="text-xs text-red-600 font-normal">
                          {t("web.provider.pages.team/payroll/[id].clawback")}: {fmt(Number(item.commission_clawback))}
                        </p>
                      ) : null}
                      {Number(item.carry_forward_in) !== 0 ? (
                        <p className="text-xs text-gray-600 font-normal">
                          {t("web.provider.pages.team/payroll/[id].carryForwardIn")}: {fmt(Number(item.carry_forward_in))}
                        </p>
                      ) : null}
                      {carryOut !== 0 ? (
                        <p className="text-xs text-gray-600 font-normal">
                          {t("web.provider.pages.team/payroll/[id].carryForwardOut")}: {fmt(carryOut)}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-end">{fmt(Number(item.commission_amount || 0))}</TableCell>
                    <TableCell className="text-end">{fmt(Number(item.hourly_amount || 0))}</TableCell>
                    <TableCell className="text-end">{fmt(Number(item.salary_amount || 0))}</TableCell>
                    <TableCell className="text-end">{fmt(Number(item.tips_amount || 0))}</TableCell>
                    <TableCell className="text-end">
                      {canEditDraft ? (
                        <Input
                          inputMode="decimal"
                          className="h-8 w-24 ms-auto text-end"
                          value={manualStr}
                          onChange={(e) => setField({ manual_deductions: e.target.value })}
                        />
                      ) : (
                        fmt(parseMoney(manualStr))
                      )}
                    </TableCell>
                    <TableCell className="text-end text-gray-700">
                      {canEditDraft ? (
                        <Input
                          inputMode="decimal"
                          className="h-8 w-24 ms-auto text-end"
                          value={taxStr}
                          onChange={(e) => setField({ tax_deduction: e.target.value })}
                        />
                      ) : (
                        fmt(parseMoney(taxStr))
                      )}
                    </TableCell>
                    <TableCell className="text-end text-gray-700">
                      {canEditDraft ? (
                        <Input
                          inputMode="decimal"
                          className="h-8 w-24 ms-auto text-end"
                          value={uifStr}
                          onChange={(e) => setField({ uif_contribution: e.target.value })}
                        />
                      ) : (
                        fmt(parseMoney(uifStr))
                      )}
                    </TableCell>
                    <TableCell className="min-w-[140px] max-w-[220px]">
                      {canEditDraft ? (
                        <Textarea
                          rows={2}
                          className="text-sm min-h-[52px]"
                          value={edit?.notes ?? ""}
                          onChange={(e) => setField({ notes: e.target.value })}
                        />
                      ) : (
                        <span className="text-sm text-gray-800">{item.notes || t("web.provider.common.emDash")}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-end font-semibold">
                      {fmt(canEditDraft ? preview.netPay : Number(item.net_pay || 0))}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <div className="mt-4 pt-4 border-t flex justify-end">
          <div className="text-end">
            <p className="text-sm text-gray-600">{t("web.provider.pages.team/payroll/[id].totalGross", { amount: fmt(totalGross) })}</p>
            <p className="font-semibold">{t("web.provider.pages.team/payroll/[id].totalNet", { amount: fmt(totalNet) })}</p>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}
