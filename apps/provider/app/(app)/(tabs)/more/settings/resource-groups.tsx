import { useState, useCallback, useMemo } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
  TextInput,
  Alert,
  Switch,
} from "react-native";
import { useTranslation } from "@beautonomi/i18n";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { Colors } from "@/constants/colors";
import { useApi, useApiPost, useApiMutation } from "@/hooks/useApi";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { EmptyState } from "@/components/ui/EmptyState";
import { SkeletonList } from "@/components/ui/Skeleton";
import { StatCard } from "@/components/ui/StatCard";
import { SearchBar } from "@/components/ui/SearchBar";
import { twStyle } from "@/lib/twStyle";
import { verticalFlatListPerf } from "@/lib/flatListPerformance";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

interface ResourceGroup {
  id: string;
  name: string;
  description: string | null;
  color: string;
  is_active: boolean;
  resource_count?: number;
  created_at: string;
}

const COLORS = [
  Colors.primary,
  "#6366f1",
  "#22c55e",
  "#f59e0b",
  "#3b82f6",
  "#ec4899",
  "#14b8a6",
  "#ef4444",
  "#8b5cf6",
  "#06b6d4",
  "#84cc16",
  "#f97316",
];

export default function ResourceGroupsScreen() {
  const { t } = useTranslation();
  const rg = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.resourceGroups.${key}`, opts) as string,
    [t],
  );
  const [refreshing, setRefreshing] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ResourceGroup | null>(null);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<{
    name: string;
    description: string;
    color: string;
    is_active: boolean;
  }>({
    name: "",
    description: "",
    color: Colors.primary,
    is_active: true,
  });

  const { data: groups, loading, refresh } = useApi<ResourceGroup[]>(
    "/api/provider/resource-groups"
  );
  const { execute: createGroup, loading: creating } = useApiPost<any, any>(
    "/api/provider/resource-groups"
  );
  const { execute: updateGroup, loading: updating } = useApiMutation("patch");
  const { execute: deleteGroup } = useApiMutation("delete");

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const filtered = useMemo(() => {
    if (!groups) return [];
    const q = search.toLowerCase();
    return groups.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.description?.toLowerCase().includes(q)
    );
  }, [groups, search]);

  const activeCount = useMemo(
    () => groups?.filter((g) => g.is_active).length ?? 0,
    [groups]
  );
  const totalResources = useMemo(
    () => groups?.reduce((sum, g) => sum + (g.resource_count ?? 0), 0) ?? 0,
    [groups]
  );

  function openCreate() {
    setEditing(null);
    setForm({ name: "", description: "", color: Colors.primary, is_active: true });
    setShowForm(true);
  }

  function openEdit(group: ResourceGroup) {
    setEditing(group);
    setForm({
      name: group.name,
      description: group.description ?? "",
      color: group.color,
      is_active: group.is_active,
    });
    setShowForm(true);
  }

  async function handleSave() {
    if (!form.name.trim()) {
      alertAfterSheetsHidden(rg("requiredTitle"), rg("requiredBody"));
      return;
    }
    const payload = {
      name: form.name.trim(),
      description: form.description.trim() || undefined,
      color: form.color,
      is_active: form.is_active,
    };
    if (editing) {
      const { error } = await updateGroup(
        `/api/provider/resource-groups/${editing.id}`,
        payload
      );
      if (error) {
        alertAfterSheetsHidden(rg("errorTitle"), error);
        return;
      }
    } else {
      const { error } = await createGroup(payload);
      if (error) {
        alertAfterSheetsHidden(rg("errorTitle"), error);
        return;
      }
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setShowForm(false);
    refresh();
  }

  async function handleToggleActive(group: ResourceGroup) {
    const { error } = await updateGroup(
      `/api/provider/resource-groups/${group.id}`,
      { is_active: !group.is_active }
    );
    if (error) alertAfterSheetsHidden(rg("errorTitle"), error);
    else refresh();
  }

  function handleDelete(group: ResourceGroup) {
    alertAfterSheetsHidden(rg("deleteTitle"), rg("deleteBody", { name: group.name }), [
      { text: rg("cancel"), style: "cancel" },
      {
        text: rg("delete"),
        style: "destructive",
        onPress: async () => {
          const { error } = await deleteGroup(
            `/api/provider/resource-groups/${group.id}`
          );
          if (error) alertAfterSheetsHidden(rg("errorTitle"), error);
          else refresh();
        },
      },
    ]);
  }

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={rg("title")}
        showBack
        subtitle={rg("subtitle", { count: groups?.length ?? 0 })}
        rightAction={
          <TouchableOpacity
            style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-gray-900")}
            onPress={openCreate}
          >
            <Ionicons name="add" size={20} color="#fff" />
          </TouchableOpacity>
        }
      />

      {/* Stats */}
      {groups && groups.length > 0 && (
        <View style={twStyle("mb-3 flex-row")}>
          <View style={[twStyle("flex-1"), { marginEnd: 12 }]}>
            <StatCard
              title={rg("statActive")}
              value={String(activeCount)}
              icon="layers-outline"
              iconColor="#22c55e"
              iconBg="bg-green-50"
              compact
            />
          </View>
          <View style={twStyle("flex-1")}>
            <StatCard
              title={rg("statResources")}
              value={String(totalResources)}
              icon="cube-outline"
              iconColor="#6366f1"
              iconBg="bg-indigo-50"
              compact
            />
          </View>
        </View>
      )}

      {/* Search */}
      {groups && groups.length > 2 && (
        <View style={twStyle("mb-3")}>
          <SearchBar
            value={search}
            onChangeText={setSearch}
            placeholder={rg("searchPlaceholder")}
          />
        </View>
      )}

      {loading && !groups ? (
        <SkeletonList rows={4} />
      ) : !filtered.length ? (
        <EmptyState
          icon="layers-outline"
          title={search ? rg("emptyMatches") : rg("emptyTitle")}
          description={
            search
              ? rg("emptyMatchesHint")
              : rg("emptyHint")
          }
        />
      ) : (
        <FlatList
          {...verticalFlatListPerf}
          data={filtered}
          keyExtractor={(g: ResourceGroup) => g.id}
          showsVerticalScrollIndicator={false}
          refreshing={refreshing}
          onRefresh={handleRefresh}
          contentContainerStyle={{ paddingBottom: 120 }}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          renderItem={({ item: group }: { item: ResourceGroup }) => (
            <TouchableOpacity
              style={twStyle(`rounded-xl border bg-white p-4 ${
                group.is_active ? "border-gray-100" : "border-gray-100 opacity-60"
              }`)}
              onPress={() => openEdit(group)}
              activeOpacity={0.7}
            >
              <View style={twStyle("flex-row items-center")}>
                <View
                  style={[twStyle("h-10 w-10 items-center justify-center rounded-xl"), { backgroundColor: group.color + "20" }]}
                >
                  <View
                    style={[twStyle("h-4 w-4 rounded-full"), { backgroundColor: group.color }]}
                  />
                </View>
                <View style={twStyle("ms-3 flex-1")}>
                  <View style={twStyle("flex-row items-center")}>
                    <Text style={[twStyle("text-sm font-semibold text-gray-900"), { marginEnd: 8 }]}>
                      {group.name}
                    </Text>
                    {!group.is_active && (
                      <View style={twStyle("rounded-full bg-gray-100 px-2 py-0.5")}>
                        <Text style={twStyle("text-[10px] font-medium text-gray-500")}>
                          {rg("inactive")}
                        </Text>
                      </View>
                    )}
                  </View>
                  {group.description && (
                    <Text style={twStyle("mt-0.5 text-xs text-gray-500")} numberOfLines={1}>
                      {group.description}
                    </Text>
                  )}
                  {group.resource_count !== undefined && (
                    <Text style={twStyle("mt-0.5 text-xs text-indigo-500")}>
                      {rg("resourceCount", { count: group.resource_count })}
                    </Text>
                  )}
                </View>
                <View style={twStyle("flex-row items-center")}>
                  <TouchableOpacity
                    onPress={() => handleToggleActive(group)}
                    style={[twStyle("rounded-full p-1"), { marginEnd: 8 }]}
                  >
                    <Ionicons
                      name={group.is_active ? "eye-outline" : "eye-off-outline"}
                      size={18}
                      color={group.is_active ? "#22c55e" : "#9ca3af"}
                    />
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => handleDelete(group)}>
                    <Ionicons name="trash-outline" size={18} color="#ef4444" />
                  </TouchableOpacity>
                </View>
              </View>
            </TouchableOpacity>
          )}
        />
      )}

      <BottomSheet
        visible={showForm}
        onClose={() => setShowForm(false)}
        title={editing ? rg("editTitle") : rg("newTitle")}
      >
        <View>
          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {rg("nameLabel")}
          </Text>
          <TextInput
            style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
            value={form.name}
            onChangeText={(text) => setForm((p) => ({ ...p, name: text }))}
            placeholder={rg("namePlaceholder")}
            placeholderTextColor="#9ca3af"
          />
          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {rg("description")}
          </Text>
          <TextInput
            style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
            value={form.description}
            onChangeText={(text) => setForm((p) => ({ ...p, description: text }))}
            placeholder={rg("descriptionPlaceholder")}
            placeholderTextColor="#9ca3af"
            multiline
          />
          <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{rg("color")}</Text>
          <View style={twStyle("mb-3 flex-row flex-wrap")}>
            {COLORS.map((c) => (
              <TouchableOpacity
                key={c}
                style={[twStyle(`h-10 w-10 items-center justify-center rounded-full ${
                  form.color === c ? "border-2 border-gray-900" : ""
                }`), { backgroundColor: c, marginEnd: 12, marginBottom: 12 }]}
                onPress={() => setForm((p) => ({ ...p, color: c }))}
              >
                {form.color === c && (
                  <Ionicons name="checkmark" size={18} color="#fff" />
                )}
              </TouchableOpacity>
            ))}
          </View>
          <View style={twStyle("mb-4 flex-row items-center justify-between")}>
            <Text style={twStyle("text-sm font-medium text-gray-700")}>{rg("active")}</Text>
            <Switch
              value={form.is_active}
              onValueChange={(v) => setForm((p) => ({ ...p, is_active: v }))}
              trackColor={{ false: "#d1d5db", true: "#818cf8" }}
              thumbColor={form.is_active ? "#6366f1" : "#f4f4f5"}
            />
          </View>
          <ActionButton
            label={editing ? rg("updateGroup") : rg("createGroup")}
            onPress={handleSave}
            loading={creating || updating}
            fullWidth
          />
        </View>
      </BottomSheet>
    </ScreenContainer>
  );
}
