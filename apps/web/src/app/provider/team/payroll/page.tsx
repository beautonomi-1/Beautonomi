"use client";

import { useTranslation } from "@beautonomi/i18n";
import React, { useState, useEffect, useMemo, useRef } from "react";
import { usePermissions } from "@/hooks/usePermissions";
import { PageHeader } from "@/components/provider/PageHeader";
import { SectionCard } from "@/components/provider/SectionCard";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { DollarSign, Plus, ChevronRight, Calendar } from "lucide-react";
import { format, subDays } from "date-fns";
import { boundsForPayPeriodPreset, payPeriodYmdInTimezone, type PayPeriodTypePreset } from "@/lib/payroll/pay-period-presets";
import { toast } from "sonner";
import Link from "next/link";
import { fetcher } from "@/lib/http/fetcher";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";

interface PayRun {
  id: string;
  pay_period_start: string;
  pay_period_end: string;
  status: string;
  created_at: string;
  approved_at?: string;
}

export default function PayrollPage() {
  const { t } = useTranslation();
  const { provider, isLoading: portalLoading } = useProviderPortal();
  const isFreelancer = provider?.business_type === "freelancer";
  const { hasPermission } = usePermissions();
  const canManagePayroll = useMemo(() => hasPermission("manage_payroll"), [hasPermission]);
  const canViewOwnEarnings = useMemo(() => hasPermission("view_own_earnings"), [hasPermission]);
  const [payRuns, setPayRuns] = useState<PayRun[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const initialAnchor = subDays(new Date(), 7);
  const initialBounds = boundsForPayPeriodPreset("weekly", initialAnchor);
  const [periodStart, setPeriodStart] = useState(initialBounds.start);
  const [periodEnd, setPeriodEnd] = useState(initialBounds.end);
  const [periodType, setPeriodType] = useState<PayPeriodTypePreset>("weekly");
  const [isCreating, setIsCreating] = useState(false);
  const seededPeriod = useRef(false);
  const salonTimezone = provider?.timezone?.trim() || "Africa/Johannesburg";

  useEffect(() => {
    if (seededPeriod.current || portalLoading) return;
    seededPeriod.current = true;
    const anchor = payPeriodYmdInTimezone(new Date(), salonTimezone, -7);
    const bounds = boundsForPayPeriodPreset("weekly", new Date(`${anchor}T12:00:00`));
    setPeriodStart(bounds.start);
    setPeriodEnd(bounds.end);
  }, [portalLoading, salonTimezone]);

  useEffect(() => {
    if (portalLoading) return;
    if (isFreelancer) {
      setIsLoading(false);
      return;
    }
    void loadPayRuns();
  }, [portalLoading, isFreelancer]);

  useEffect(() => {
    if (!canManagePayroll && isCreateOpen) setIsCreateOpen(false);
  }, [canManagePayroll, isCreateOpen]);

  useEffect(() => {
    if (!seededPeriod.current || periodType === "custom") return;
    const bounds = boundsForPayPeriodPreset(periodType, new Date(periodEnd + "T12:00:00"));
    setPeriodStart(bounds.start);
    setPeriodEnd(bounds.end);
  }, [periodType]);

  const loadPayRuns = async () => {
    try {
      setIsLoading(true);
      const response = await fetcher.get<{ data: PayRun[] }>("/api/provider/pay-runs");
      setPayRuns(response?.data ?? []);
    } catch (err) {
      console.error("Failed to load pay runs:", err);
      toast.error(t("web.provider.pages.team/payroll.failedToLoad"));
      setPayRuns([]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleCreate = async () => {
    try {
      setIsCreating(true);
      const res = await fetcher.post<{ data: { id: string } }>("/api/provider/pay-runs", {
        pay_period_start: periodStart,
        pay_period_end: periodEnd,
        period_type: periodType,
      });
      const id = (res as any)?.data?.id ?? (res as any)?.id;
      toast.success(t("web.provider.pages.team/payroll.created"));
      setIsCreateOpen(false);
      if (id) window.location.href = `/provider/team/payroll/${id}`;
      else loadPayRuns();
    } catch (err: any) {
      toast.error(err?.message || t("web.provider.pages.team/payroll.failedToCreate"));
    } finally {
      setIsCreating(false);
    }
  };

  const statusColor = (s: string) => {
    if (s === "draft") return "bg-amber-100 text-amber-800";
    if (s === "approved") return "bg-blue-100 text-blue-800";
    if (s === "paid") return "bg-green-100 text-green-800";
    return "bg-gray-100 text-gray-800";
  };

  return (
    <div className="w-full max-w-full space-y-4 sm:space-y-6">
      <PageHeader
        title={t("web.provider.sidebar.items.payroll")}
        subtitle={t("web.provider.pages.team/payroll.subtitle")}
        primaryAction={
          canManagePayroll && !isFreelancer
            ? {
                label: t("web.provider.pages.team/payroll.newPayRun"),
                onClick: () => setIsCreateOpen(true),
                icon: <Plus className="w-4 h-4 me-2" />,
              }
            : undefined
        }
      />

      {!isFreelancer && canManagePayroll ? (
        <SectionCard className="p-4">
          <p className="text-sm text-gray-700">
            {t("web.provider.pages.team/payroll.howItWorks")}
          </p>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
            <Link href="/provider/settings/team/commissions" className="text-sm font-medium text-primary hover:underline">
              {t("web.provider.pages.team/payroll.howPeopleArePaid")}
            </Link>
            {canViewOwnEarnings ? (
              <Link href="/provider/team/my-earnings" className="text-sm font-medium text-primary hover:underline">
                {t("web.provider.pages.team/payroll.myPayslips")}
              </Link>
            ) : null}
          </div>
        </SectionCard>
      ) : null}

      {!isFreelancer && !canManagePayroll && canViewOwnEarnings ? (
        <SectionCard className="p-4">
          <p className="text-sm text-gray-700">
            {t("web.provider.pages.team/payroll.staffHowItWorks")}
          </p>
          <Link href="/provider/team/my-earnings" className="mt-3 inline-block text-sm font-medium text-primary hover:underline">
            {t("web.provider.pages.team/payroll.myPayslips")}
          </Link>
        </SectionCard>
      ) : null}

      {isFreelancer ? (
        <SectionCard className="p-8">
          <h3 className="font-medium text-gray-900 mb-2">
            {t("web.provider.pages.team/payroll.freelancerTitle")}
          </h3>
          <p className="text-sm text-gray-600 mb-4">
            {t("web.provider.pages.team/payroll.freelancerBody")}
          </p>
          <Link href="/provider/settings/upgrade-to-salon" className="text-sm font-medium text-primary hover:underline">
            {t("web.provider.teamMembers.upgradeToSalonLink")}
          </Link>
        </SectionCard>
      ) : isLoading ? (
        <SectionCard>
          <Skeleton className="h-48 w-full" />
        </SectionCard>
      ) : payRuns.length === 0 ? (
        <SectionCard className="p-8 text-center">
          <DollarSign className="w-12 h-12 text-gray-400 mx-auto mb-4" />
          <h3 className="font-medium text-gray-900 mb-2">{t("web.provider.pages.team/payroll.emptyTitle")}</h3>
          <p className="text-sm text-gray-600 mb-4">
            {canManagePayroll
              ? t("web.provider.pages.team/payroll.emptyOwner")
              : t("web.provider.pages.team/payroll.emptyStaff")}
          </p>
          {canManagePayroll && (
            <Button onClick={() => setIsCreateOpen(true)} className="bg-primary hover:bg-primary-hover">
              {t("web.provider.pages.team/payroll.createPayRun")}
            </Button>
          )}
        </SectionCard>
      ) : (
        <SectionCard>
          <div className="divide-y">
            {payRuns.map((pr) => (
              <Link
                key={pr.id}
                href={`/provider/team/payroll/${pr.id}`}
                className="flex items-center justify-between py-4 hover:bg-gray-50 px-2 -mx-2 rounded-lg transition-colors"
              >
                <div className="flex items-center gap-3">
                  <Calendar className="w-5 h-5 text-gray-500" />
                  <div>
                    <p className="font-medium">
                      {format(new Date(`${pr.pay_period_start.slice(0, 10)}T12:00:00`), "MMM d")} – {format(new Date(`${pr.pay_period_end.slice(0, 10)}T12:00:00`), "MMM d, yyyy")}
                    </p>
                    <p className="text-xs text-gray-500">{t("web.provider.pages.team/payroll.createdOn", { date: format(new Date(pr.created_at), "MMM d, yyyy") })}</p>
                  </div>
                  <Badge className={statusColor(pr.status)}>{pr.status}</Badge>
                </div>
                <ChevronRight className="w-5 h-5 text-gray-400" />
              </Link>
            ))}
          </div>
        </SectionCard>
      )}

      <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("web.provider.pages.team/payroll.createPayRun")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div>
              <Label>{t("web.provider.pages.team/payroll.periodStart")}</Label>
              <Input
                type="date"
                value={periodStart}
                onChange={(e) => setPeriodStart(e.target.value)}
                className="mt-1"
              />
            </div>
            <div>
              <Label>{t("web.provider.pages.team/payroll.periodEnd")}</Label>
              <Input
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
                className="mt-1"
              />
            </div>
            <div>
              <Label>{t("web.provider.pages.team/payroll.periodType")}</Label>
              <select
                value={periodType}
                onChange={(e) => setPeriodType(e.target.value as PayPeriodTypePreset)}
                className="w-full mt-1 h-10 rounded-md border border-input bg-background px-3 py-2"
              >
                <option value="weekly">{t("web.provider.pages.team/payroll.weekly")}</option>
                <option value="biweekly">{t("web.provider.pages.team/payroll.biweekly")}</option>
                <option value="semi_monthly">{t("web.provider.pages.team/payroll.semiMonthly")}</option>
                <option value="monthly">{t("web.provider.pages.team/payroll.monthly")}</option>
                <option value="custom">{t("web.provider.pages.team/payroll.custom")}</option>
              </select>
              <p className="text-xs text-gray-500 mt-1">
                {format(new Date(periodStart + "T12:00:00"), "MMM d, yyyy")} –{" "}
                {format(new Date(periodEnd + "T12:00:00"), "MMM d, yyyy")}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsCreateOpen(false)}>{t("web.provider.common.cancel")}</Button>
            <Button onClick={handleCreate} disabled={isCreating} className="bg-primary hover:bg-primary-hover">
              {isCreating ? t("web.provider.pages.team/payroll.creating") : t("web.provider.common.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
