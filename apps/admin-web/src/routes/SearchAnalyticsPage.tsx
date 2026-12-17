import { useQuery } from "@tanstack/react-query";
import { adminApi } from "@/lib/adminClient";
import { useSuperadminPage } from "@/hooks/useSuperadminPage";
import { useAdminDocumentTitle } from "@/hooks/useAdminDocumentTitle";
import { AdminPageHeader } from "@/components/ui/AdminPageHeader";
import { AdminPanel } from "@/components/ui/AdminPanel";
import { AdminMetricCard } from "@/components/ui/AdminMetricCard";
import { AdminQueryBlock } from "@/components/admin/AdminQueryBlock";

type SearchOverview = {
  period?: string;
  searches?: number;
  interpreted_share?: number;
  zero_result_rate?: number;
};

export default function SearchAnalyticsPage() {
  useAdminDocumentTitle("Search intelligence");
  const { allowed, denied } = useSuperadminPage("Search intelligence is superadmin-only.");

  const q = useQuery({
    queryKey: ["admin", "search", "overview"],
    queryFn: () => adminApi.getJson<SearchOverview>("/api/admin/search/overview"),
    enabled: allowed,
  });

  if (denied) return denied;

  return (
    <div className="space-y-6 p-6">
      <AdminPageHeader title="Search intelligence" description="Natural language search usage (last 7 days)" />
      <AdminQueryBlock query={q}>
        {(data) => (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <AdminMetricCard label="Searches" value={String(data?.searches ?? "—")} />
              <AdminMetricCard
                label="Interpreted share"
                value={data?.interpreted_share != null ? `${Math.round(data.interpreted_share * 100)}%` : "—"}
              />
              <AdminMetricCard
                label="Zero-result rate"
                value={data?.zero_result_rate != null ? `${Math.round(data.zero_result_rate * 100)}%` : "—"}
              />
            </div>
            <AdminPanel className="mt-6 p-4 text-sm text-gray-600">
              Enable <code>search.natural_language</code> in Feature Flags to collect live traffic. Demand gaps and
              synonyms management extend this dashboard as traffic grows.
            </AdminPanel>
          </>
        )}
      </AdminQueryBlock>
    </div>
  );
}