import { useState, useCallback } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
} from "react-native";
import { shareAfterSheetsHidden } from "@/lib/after-modal-settled";
import { useTranslation } from "@beautonomi/i18n";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useApi, MONEY_SURFACE_TIMEOUT_MS } from "@/hooks/useApi";
import { useProvider } from "@/providers/ProviderContext";
import { appendReportLocation } from "@/lib/reportLocationQuery";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { FilterChipGroup } from "@/components/ui/FilterChip";
import { StatCard } from "@/components/ui/StatCard";
import { EmptyState } from "@/components/ui/EmptyState";
import { FinanceReportError } from "@/components/finance/FinanceReportError";
import { SkeletonList } from "@/components/ui/Skeleton";
import { formatCurrency } from "@/lib/format";
import { twStyle } from "@/lib/twStyle";
import { verticalFlatListPerf } from "@/lib/flatListPerformance";
import { ReportResponsiveStatRow } from "@/components/reports/ReportResponsiveStatRow";

interface PackageReport {
  id: string;
  name: string;
  total_sold: number;
  total_revenue: number;
  services_included: number;
}

interface PackageStats {
  total_packages: number;
  total_sold: number;
  total_revenue: number;
}

const PERIOD_FILTERS = [
  { labelKey: "periodAllTime", value: "all" },
  { labelKey: "periodLast30", value: "month" },
  { labelKey: "periodLast90", value: "quarter" },
  { labelKey: "periodLast365", value: "year" },
] as const;

export default function PackageReportScreen() {
  const { t } = useTranslation();
  const pk = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.packagesOverview.${key}`, opts) as string,
    [t],
  );
  const { selectedLocationId } = useProvider();
  const [refreshing, setRefreshing] = useState(false);
  const [period, setPeriod] = useState("month");

  const packagesUrl = appendReportLocation(`/api/provider/reports/packages?period=${period}`, selectedLocationId);
  const { data: reportData, loading, error: dataError, errorCode: dataErrorCode, refresh } = useApi<{
    stats: PackageStats;
    packages: PackageReport[];
    reportBasis?: string;
    timezone?: string;
    fromYmd?: string;
    toYmd?: string;
    basis?: Record<string, string>;
  }>(packagesUrl, { timeoutMs: MONEY_SURFACE_TIMEOUT_MS });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const stats = reportData?.stats;
  const packages = reportData?.packages ?? [];
  const basisText =
    typeof reportData?.reportBasis === "string" && reportData.reportBasis.trim()
      ? reportData.reportBasis
      : "";

  async function handleExport() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const tz = reportData?.timezone ?? "";
    const window =
      typeof reportData?.fromYmd === "string" && typeof reportData?.toYmd === "string"
        ? `${reportData.fromYmd}–${reportData.toYmd}`
        : "";
    const esc = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
    const header = [
      `key,value`,
      `${esc("timezone")},${esc(tz)}`,
      `${esc("period")},${esc(period)}`,
      `${esc("calendar_window")},${esc(window)}`,
      "",
      pk("csvHeader"),
    ].join("\n");
    const rows = packages.map(
      (p) =>
        `${esc(p.name)},${p.total_sold},${p.total_revenue},${p.services_included}`,
    );
    const csv = `${header}\n${rows.join("\n")}`;
    try {
      await shareAfterSheetsHidden({ message: csv, title: pk("exportTitle") });
    } catch {}
  }

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={pk("title")}
        showBack
        subtitle={pk("subtitle")}
        rightAction={
          <TouchableOpacity
            style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-gray-100")}
            onPress={handleExport}
          >
            <Ionicons name="download-outline" size={18} color="#374151" />
          </TouchableOpacity>
        }
      />

      {basisText ? (
        <View style={twStyle("mb-3 rounded-2xl border border-teal-100 bg-teal-50/90 px-4 py-3")}>
          <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-teal-900")}>
            {pk("basis")}
          </Text>
          <Text style={twStyle("mt-2 text-sm leading-5 text-teal-950")}>{basisText}</Text>
          {reportData?.timezone ? (
            <Text style={twStyle("mt-2 text-xs text-teal-900/85")}>{pk("timezone", { tz: reportData.timezone })}</Text>
          ) : null}
        </View>
      ) : null}

      <View style={twStyle("mb-3")}>
        <ReportResponsiveStatRow>
          <StatCard
            title={pk("inCatalog")}
            value={String(stats?.total_packages ?? 0)}
            icon="layers-outline"
            iconColor="#6366f1"
            iconBg="bg-indigo-50"
            compact
          />
          <StatCard
            title={pk("bookings")}
            value={String(stats?.total_sold ?? 0)}
            icon="calendar-outline"
            iconColor="#0f766e"
            iconBg="bg-teal-50"
            compact
          />
          <StatCard
            title={pk("bookedValue")}
            value={formatCurrency(stats?.total_revenue ?? 0)}
            icon="cash-outline"
            iconColor="#22c55e"
            iconBg="bg-green-50"
            compact
          />
        </ReportResponsiveStatRow>
      </View>

      <View style={twStyle("mb-3")}>
        <FilterChipGroup
          options={PERIOD_FILTERS.map((p) => ({ label: pk(p.labelKey), value: p.value }))}
          selected={period}
          onSelect={setPeriod}
        />
      </View>

      {loading && !reportData ? (
        <SkeletonList rows={5} />
      ) : !loading && dataError && !reportData ? (
        <FinanceReportError error={dataError} errorCode={dataErrorCode} onRetry={refresh} />
      ) : packages.length === 0 ? (
        <EmptyState icon="layers-outline" title={pk("emptyTitle")} description={pk("emptyDesc")} />
      ) : (
        <FlatList
          {...verticalFlatListPerf}
          data={packages}
          keyExtractor={(p: PackageReport) => p.id}
          showsVerticalScrollIndicator={false}
          refreshing={refreshing}
          onRefresh={handleRefresh}
          contentContainerStyle={{ paddingBottom: 120 }}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          renderItem={({ item: pkg }: { item: PackageReport }) => (
            <View style={twStyle("rounded-xl border border-gray-100 bg-white p-4")}>
              <View style={twStyle("flex-row items-start justify-between gap-3")}>
                <View style={twStyle("flex-1")}>
                  <Text style={twStyle("text-sm font-semibold text-gray-900")}>{pkg.name}</Text>
                  <Text style={twStyle("mt-0.5 text-xs text-gray-500")}>
                    {pk("servicesInPackage", { count: pkg.services_included })}
                  </Text>
                  <View style={twStyle("mt-2 flex-row flex-wrap gap-x-4 gap-y-1")}>
                    <View style={twStyle("flex-row items-center")}>
                      <Ionicons name="cart-outline" size={12} color="#6b7280" style={{ marginEnd: 4 }} />
                      <Text style={twStyle("text-xs text-gray-600")}>{pk("bookingsCount", { count: pkg.total_sold })}</Text>
                    </View>
                  </View>
                </View>
                <View style={twStyle("items-end")}>
                  <Text style={twStyle("text-base font-bold text-gray-900")}>
                    {formatCurrency(pkg.total_revenue)}
                  </Text>
                  <Text style={twStyle("mt-0.5 text-[10px] text-gray-400")}>{pk("bookedValueLabel")}</Text>
                </View>
              </View>
            </View>
          )}
        />
      )}
    </ScreenContainer>
  );
}
