"use client";

import { useTranslation } from "@beautonomi/i18n";
import React, { useState, useEffect, useCallback } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Link from "next/link";
import { providerApi } from "@/lib/provider-portal/api";
import type { CalendarSync, CalendarProvider } from "@/lib/provider-portal/types";
import { PageHeader } from "@/components/provider/PageHeader";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { SectionCard } from "@/components/provider/SectionCard";
import { Plus, Trash2, RefreshCw, Calendar } from "lucide-react";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";
import { format } from "date-fns";
import { FetchError } from "@/lib/http/fetcher";
import { SubscriptionGate } from "@/components/provider/SubscriptionGate";
import { getUpgradeMessage, isPlanGateErrorCode } from "@/lib/subscriptions/subscription-upgrade-copy";

export default function CalendarIntegrationPage() {
  const { t } = useTranslation();
  const searchParams = useSearchParams();
  const router = useRouter();

  const [syncs, setSyncs] = useState<CalendarSync[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [_selectedProvider, _setSelectedProvider] = useState<CalendarProvider | null>(null);
  const [_enabledProviders, setEnabledProviders] = useState<string[]>([]);
  const [subscriptionRequired, setSubscriptionRequired] = useState(false);
  const [subscriptionGateMessage, setSubscriptionGateMessage] = useState<string | null>(null);

  // Check for OAuth callback results
  useEffect(() => {
    const success = searchParams?.get("success");
    const error = searchParams?.get("error");
    const provider = searchParams?.get("provider");

    if (success === "true" && provider) {
      toast.success(t("web.provider.settings.pages.calendar-integration.connectedSuccess", { provider }));
      loadSyncs();
      // Clean URL
      router.replace("/provider/settings/calendar-integration");
    } else if (error) {
      toast.error(t("web.provider.settings.pages.calendar-integration.failedToConnectWithError", { error }));
      router.replace("/provider/settings/calendar-integration");
    }
  }, [searchParams, router]);

  const loadSyncs = useCallback(async () => {
    try {
      setIsLoading(true);
      const data = await providerApi.listCalendarSyncs();
      setSyncs(data);
      
      // Load enabled providers
      try {
        const { fetcher } = await import("@/lib/http/fetcher");
        const result = await fetcher.get<{ data: { providers?: string[] } }>("/api/provider/calendar/providers");
        setEnabledProviders(result.data?.providers || []);
      } catch (error) {
        console.warn("Failed to load enabled providers, showing all:", error);
        // If we can't load enabled providers, show all by default
        setEnabledProviders(["google", "outlook", "apple"]);
      }
    } catch (error) {
      if (error instanceof FetchError && isPlanGateErrorCode(error.code)) {
        setSubscriptionRequired(true);
        setSubscriptionGateMessage(error.message || getUpgradeMessage("integrations.calendar"));
        return;
      }
      console.error("Failed to load calendar syncs:", error);
      toast.error(t("web.provider.settings.pages.calendar-integration.failedToLoadCalendarIntegrations"));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSyncs();
  }, [loadSyncs]);

  const _handleConnect = async (provider: CalendarProvider) => {
    try {
      const { url } = await providerApi.getCalendarAuthUrl(provider);
      // Redirect to OAuth URL (will redirect back after auth)
      window.location.href = url;
    } catch (error: any) {
      console.error("Failed to initiate calendar connection:", error);
      const errorMessage = error?.error?.message || error?.message || t("web.provider.settings.pages.calendar-integration.failedToConnect");
      const errorCode = error?.error?.code || error?.code;

      if (errorCode === "CONFIG_ERROR") {
        toast.error(
          t("web.provider.settings.pages.calendar-integration.configError"),
          { duration: 8000 }
        );
      } else if (errorCode === "INTEGRATION_DISABLED") {
        toast.error(
          errorMessage || t("web.provider.settings.pages.calendar-integration.integrationDisabled"),
          { duration: 8000 }
        );
      } else if (isPlanGateErrorCode(errorCode)) {
        toast.error(errorMessage || getUpgradeMessage("integrations.calendar"), {
          action: {
            label: t("web.provider.settings.pages.calendar-integration.viewPlans"),
            onClick: () => router.push("/provider/subscription"),
          },
        });
      } else {
        toast.error(errorMessage);
      }
    }
  };

  const handleDisconnect = async (id: string) => {
    if (!confirm(t("web.provider.settings.pages.calendar-integration.disconnectConfirm"))) return;

    try {
      await providerApi.deleteCalendarSync(id);
      toast.success(t("web.provider.settings.pages.calendar-integration.calendarDisconnected"));
      loadSyncs();
    } catch (error) {
      console.error("Failed to disconnect calendar:", error);
      toast.error(t("web.provider.settings.pages.calendar-integration.failedToDisconnectCalendar"));
    }
  };

  const handleSync = async (sync: CalendarSync) => {
    try {
      toast.info(t("web.provider.settings.pages.calendar-integration.syncing"));
      await providerApi.syncCalendarToAppointments(sync.id);
      toast.success(t("web.provider.settings.pages.calendar-integration.calendarSyncedSuccessfully"));
      loadSyncs();
    } catch (error) {
      if (error instanceof FetchError && isPlanGateErrorCode(error.code)) {
        toast.error(error.message || getUpgradeMessage("integrations.calendar"), {
          action: {
            label: t("web.provider.settings.pages.calendar-integration.viewPlans"),
            onClick: () => router.push("/provider/subscription"),
          },
        });
        return;
      }
      console.error("Failed to sync calendar:", error);
      toast.error(t("web.provider.settings.pages.calendar-integration.failedToSyncCalendar"));
    }
  };

  const getProviderName = (provider: CalendarProvider) => {
    switch (provider) {
      case "google":
        return t("web.provider.portal.calendarLinkDialog.googleCalendar");
      case "apple":
        return t("web.provider.portal.calendarLinkDialog.appleCalendar");
      case "outlook":
        return t("web.provider.portal.calendarLinkDialog.microsoftOutlook");
    }
  };

  const getProviderIcon = (_provider: CalendarProvider) => {
    return <Calendar className="w-5 h-5" />;
  };

  if (isLoading) {
    return <LoadingTimeout loadingMessage={t("web.provider.settings.pages.calendar-integration.loadingCalendarIntegrations")} />;
  }

  if (subscriptionRequired) {
    return (
      <div>
        <PageHeader
          title={t("web.provider.settings.categories.appointmentActivity.items.calendarIntegration.title")}
          subtitle={t("web.provider.settings.categories.appointmentActivity.items.calendarIntegration.description")}
        />
        <SectionCard className="p-12">
          <SubscriptionGate
            feature={t("web.provider.settings.pages.calendar-integration.calendarSync")}
            message={subscriptionGateMessage || getUpgradeMessage("integrations.calendar")}
          />
        </SectionCard>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={t("web.provider.settings.categories.appointmentActivity.items.calendarIntegration.title")}
        subtitle={t("web.provider.settings.categories.appointmentActivity.items.calendarIntegration.description")}
        breadcrumbs={[
          { label: t("web.provider.common.breadcrumbHome"), href: "/" },
          { label: t("web.provider.common.breadcrumbProvider"), href: "/provider" },
          { label: t("web.provider.common.breadcrumbSettings"), href: "/provider/settings" },
          { label: t("web.provider.settings.pages.calendar-integration.calendarIntegration") },
        ]}
        primaryAction={{
          label: t("web.provider.settings.pages.calendar-integration.connectCalendar"),
          onClick: () => setIsDialogOpen(true),
          icon: <Plus className="w-4 h-4 me-2" />,
        }}
      />

      {syncs.length === 0 ? (
        <SectionCard className="p-12">
          <EmptyState
            title={t("web.provider.settings.pages.calendar-integration.noCalendarIntegrations")}
            description={t("web.provider.settings.pages.calendar-integration.connectHint")}
            action={{
              label: t("web.provider.settings.pages.calendar-integration.connectCalendar"),
              onClick: () => setIsDialogOpen(true),
            }}
          />
        </SectionCard>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {syncs.map((sync) => (
            <SectionCard key={sync.id} className="p-6">
              <div className="flex items-start justify-between mb-4">
                <div className="flex items-center gap-3">
                  {getProviderIcon(sync.provider)}
                  <div>
                    <h3 className="font-semibold">{getProviderName(sync.provider)}</h3>
                    <p className="text-sm text-gray-600">
                      {sync.sync_direction === "two_way" ? t("web.provider.settings.pages.calendar-integration.twoWaySync") : t("web.provider.settings.pages.calendar-integration.oneWaySync")}
                    </p>
                  </div>
                </div>
                {sync.is_active ? (
                  <Badge className="bg-green-100 text-green-800">{t("web.provider.common.active")}</Badge>
                ) : (
                  <Badge className="bg-gray-100 text-gray-800">{t("web.provider.common.inactive")}</Badge>
                )}
              </div>

              {sync.last_sync_date && (
                <div className="mb-4 text-sm text-gray-600">
                  <p>{t("web.provider.settings.pages.calendar-integration.lastSynced", { date: format(new Date(sync.last_sync_date), "PPp") })}</p>
                </div>
              )}

              {sync.provider === "apple" && (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="status">
                  <p>{t("web.provider.settings.pages.calendar-integration.appleNotSupported")}</p>
                  <p className="mt-1 text-xs">
                    {t("web.provider.settings.pages.calendar-integration.appleUseFeedLink")}{" "}
                    <Link href="/provider/settings/calendar/links" className="font-medium underline">
                      {t("web.provider.settings.pages.calendar-integration.openCalendarLinks")}
                    </Link>
                  </p>
                </div>
              )}

              {sync.sync_errors && sync.sync_errors.length > 0 && (
                <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
                  <p className="text-sm font-medium text-red-800 mb-1">{t("web.provider.settings.pages.calendar-integration.syncErrors")}</p>
                  <ul className="text-xs text-red-600 space-y-1">
                    {sync.sync_errors.map((error, idx) => (
                      <li key={idx}>• {error}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleSync(sync)}
                  disabled={!sync.is_active || sync.provider === "apple"}
                >
                  <RefreshCw className="w-4 h-4 me-2" />
                  {t("web.provider.settings.pages.calendar-integration.syncNow")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleDisconnect(sync.id)}
                  className="text-red-600 hover:text-red-700"
                >
                  <Trash2 className="w-4 h-4 me-2" />
                  {t("web.provider.settings.pages.calendar-integration.disconnect")}
                </Button>
              </div>
            </SectionCard>
          ))}
        </div>
      )}

      <ConnectCalendarDialog
        open={isDialogOpen}
        onOpenChange={setIsDialogOpen}
        onSuccess={loadSyncs}
      />
    </div>
  );
}

// Connect Calendar Dialog
function ConnectCalendarDialog({
  open,
  onOpenChange,
  onSuccess: _onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}) {
  const { t } = useTranslation();
  const [selectedProvider, setSelectedProvider] = useState<CalendarProvider>("google");
  const [syncDirection, setSyncDirection] = useState<"one_way" | "two_way">("two_way");
  const [isConnecting, setIsConnecting] = useState(false);
  const [enabledProviders, setEnabledProviders] = useState<string[]>([]);
  
  // Load enabled providers when dialog opens
  useEffect(() => {
    if (open) {
      import("@/lib/http/fetcher").then(({ fetcher }) =>
        fetcher.get<{ data: { providers?: string[] } }>("/api/provider/calendar/providers")
      )
        .then((result) => {
          const providers = result.data?.providers || [];
          setEnabledProviders(providers);
          // Set default provider to first enabled one
          const connectable = providers.filter((p) => p !== "apple");
          if (connectable.length > 0 && !connectable.includes(selectedProvider)) {
            setSelectedProvider(connectable[0] as CalendarProvider);
          }
        })
        .catch((error) => {
          console.warn("Failed to load enabled providers:", error);
          // Default to all providers if we can't load
          setEnabledProviders(["google", "outlook", "apple"]);
        });
    }
  }, [open, selectedProvider]);

  const handleConnect = async () => {
    setIsConnecting(true);
    try {
      const { url } = await providerApi.getCalendarAuthUrl(selectedProvider);
      // Redirect to OAuth URL
      window.location.href = url;
    } catch (error: any) {
      console.error("Failed to connect calendar:", error);
      const errorMessage = error?.error?.message || error?.message || t("web.provider.settings.pages.calendar-integration.failedToConnect");
      const errorCode = error?.error?.code;
      
      if (errorCode === "CONFIG_ERROR") {
        toast.error(
          t("web.provider.settings.pages.calendar-integration.configError"),
          { duration: 8000 }
        );
      } else if (errorCode === "INTEGRATION_DISABLED") {
        toast.error(
          errorMessage || t("web.provider.settings.pages.calendar-integration.integrationDisabled"),
          { duration: 8000 }
        );
      } else {
        toast.error(errorMessage);
      }
      setIsConnecting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("web.provider.settings.pages.calendar-integration.connectCalendar")}</DialogTitle>
          <DialogDescription>
            {t("web.provider.settings.pages.calendar-integration.chooseProvider")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <Label htmlFor="provider">{t("web.provider.settings.pages.calendar-integration.calendarProvider")}</Label>
            <Select
              value={selectedProvider}
              onValueChange={(value) => setSelectedProvider(value as CalendarProvider)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {enabledProviders.includes("google") && (
                  <SelectItem value="google">{t("web.provider.portal.calendarLinkDialog.googleCalendar")}</SelectItem>
                )}
                {enabledProviders.includes("outlook") && (
                  <SelectItem value="outlook">{t("web.provider.portal.calendarLinkDialog.microsoftOutlook")}</SelectItem>
                )}
                {enabledProviders.includes("apple") && (
                  <SelectItem value="apple" disabled>
                    {t("web.provider.settings.pages.calendar-integration.appleNotSupportedOption")}
                  </SelectItem>
                )}
                {enabledProviders.length === 0 && (
                  <SelectItem value="none" disabled>
                    {t("web.provider.settings.pages.calendar-integration.noProvidersEnabled")}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            {enabledProviders.includes("apple") && (
              <p className="mt-2 text-xs text-gray-500">
                {t("web.provider.settings.pages.calendar-integration.appleUseFeedLink")}{" "}
                <Link href="/provider/settings/calendar/links" className="font-medium text-primary underline">
                  {t("web.provider.settings.pages.calendar-integration.openCalendarLinks")}
                </Link>
              </p>
            )}
          </div>

          <div>
            <Label>{t("web.provider.settings.pages.calendar-integration.syncDirection")}</Label>
            <div className="space-y-2 mt-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="two_way"
                  checked={syncDirection === "two_way"}
                  onCheckedChange={(checked) =>
                    setSyncDirection(checked ? "two_way" : "one_way")
                  }
                />
                <Label htmlFor="two_way" className="cursor-pointer">
                  {t("web.provider.settings.pages.calendar-integration.twoWayRecommended")}
                </Label>
              </div>
              <p className="text-xs text-gray-500 ms-6">
                {t("web.provider.settings.pages.calendar-integration.twoWayHint")}
              </p>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="one_way"
                  checked={syncDirection === "one_way"}
                  onCheckedChange={(checked) =>
                    setSyncDirection(checked ? "one_way" : "two_way")
                  }
                />
                <Label htmlFor="one_way" className="cursor-pointer">
                  {t("web.provider.settings.pages.calendar-integration.oneWayAppointmentsOnly")}
                </Label>
              </div>
            </div>
          </div>

          <div className="p-3 bg-blue-50 rounded-lg text-sm text-blue-800">
            <p className="font-medium mb-1">{t("web.provider.settings.pages.calendar-integration.howItWorks")}</p>
            <ul className="list-disc list-inside space-y-1 text-xs">
              <li>{t("web.provider.settings.pages.calendar-integration.howStep1")}</li>
              <li>{t("web.provider.settings.pages.calendar-integration.howStep2")}</li>
              <li>{t("web.provider.settings.pages.calendar-integration.howStep3")}</li>
            </ul>
          </div>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isConnecting}
          >
            {t("web.provider.common.cancel")}
          </Button>
          <Button
            onClick={handleConnect}
            disabled={isConnecting || selectedProvider === "apple"}
            className="bg-primary hover:bg-primary-hover"
          >
            {isConnecting ? t("web.provider.settings.pages.calendar-integration.connecting") : t("web.provider.settings.pages.calendar-integration.connectCalendar")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
