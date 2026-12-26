/**
 * Staff member detail – profile, quick actions (permissions, locations, schedule, etc.).
 * GET /api/provider/staff/[id], PATCH for inline edit, DELETE for removal.
 */
import { useState, useCallback, useId, useMemo, useEffect, useRef } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  RefreshControl,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useRestorableScreenOverlay } from "@/hooks/useRestorableScreenOverlay";
import { alertAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";
import { cancelPendingCoordinatorRestore } from "@/lib/sheet-coordinator";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useApi, useApiMutation } from "@/hooks/useApi";
import { api } from "@/lib/api-client";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { Avatar } from "@/components/ui/Avatar";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { capitalizeFirst } from "@/lib/format";
import { twStyle } from "@/lib/twStyle";
import { useTranslation } from "@beautonomi/i18n";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { StaffProfileEditSheet } from "@/components/team/StaffProfileEditSheet";
import { useStaffAvatarUpload } from "@/components/team/StaffPhotoField";

interface StaffMember {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  avatar_url?: string | null;
  role: string;
  commission_rate?: number | null;
  commission_percentage?: number | null;
  service_commission_rate?: number | null;
  product_commission_rate?: number | null;
  public_title?: string | null;
  bookable_from?: string | null;
  is_service_provider?: boolean;
  enable_in_online_booking?: boolean;
  time_clock_enabled?: boolean;
  is_active: boolean;
  mobileReady?: boolean;
  locations?: {
    location_id: string;
    location_name: string | null;
    location_city?: string | null;
    is_primary: boolean;
  }[];
  service_ids?: string[];
}

interface ServiceItem {
  id: string;
  title: string;
}

interface LocationItem {
  id: string;
  name: string;
}

interface Shift {
  id: string | null;
  day_of_week: string;
  start_time: string | null;
  end_time: string | null;
  is_working?: boolean;
}

interface ScheduledShift {
  id: string;
  team_member_id: string;
  date: string;
  start_time: string;
  end_time: string;
  source?: "shift" | "schedule" | "location";
  is_synthetic?: boolean;
}

const SCHEDULE_DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

function getWeekStartYmd(): string {
  const today = new Date();
  const dow = (today.getDay() + 6) % 7; // Mon=0
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dow);
  const y = monday.getFullYear();
  const m = String(monday.getMonth() + 1).padStart(2, "0");
  const d = String(monday.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

interface DayOff {
  id: string;
  date: string;
  reason?: string | null;
  type?: string | null;
}

interface StaffBooking {
  id: string;
  booking_number?: string | null;
  status: string;
  scheduled_at: string;
  customer_name?: string | null;
  service_names?: string[];
  total_amount?: number;
  currency?: string;
}

interface WeeklyStat {
  day: string;
  count: number;
}

interface TeamAccessPayload {
  staff_id: string | null;
  is_business_owner?: boolean;
  can_manage_team: boolean;
  can_manage_payroll?: boolean;
}

const LINK_ITEMS: {
  id: "permissions" | "notifications" | "schedule" | "daysOff" | "commission" | "locations";
  labelKey: string;
  icon: keyof typeof Ionicons.glyphMap;
  route?: string;
  useId?: boolean;
  passStaffId?: string;
  openScope?: boolean;
}[] = [
  {
    id: "permissions",
    labelKey: "linkPermissions",
    icon: "lock-open-outline",
    route: "/(app)/(tabs)/more/settings/staff-permissions",
    useId: true,
  },
  {
    id: "notifications",
    labelKey: "linkNotifications",
    icon: "notifications-outline",
    route: "/(app)/(tabs)/more/settings/staff-notifications",
    useId: true,
  },
  {
    id: "schedule",
    labelKey: "linkSchedule",
    icon: "calendar-outline",
    route: "/(app)/(tabs)/more/staff-schedule",
    passStaffId: "staffId",
  },
  {
    id: "daysOff",
    labelKey: "linkDaysOff",
    icon: "sunny-outline",
    route: "/(app)/(tabs)/more/days-off",
    passStaffId: "staffId",
  },
  {
    id: "commission",
    labelKey: "linkCommission",
    icon: "cash-outline",
    route: "/(app)/(tabs)/more/settings/team-commissions",
    passStaffId: "staffId",
  },
  {
    id: "locations",
    labelKey: "linkLocations",
    icon: "location-outline",
    openScope: true,
  },
];

function profileCommission(
  member: StaffMember,
  label: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  const hasRate =
    member.service_commission_rate != null ||
    member.product_commission_rate != null ||
    member.commission_rate != null ||
    member.commission_percentage != null;
  if (!hasRate) return null;
  const legacy = member.commission_rate ?? member.commission_percentage ?? 0;
  const clamp = (value: number) => Math.max(0, Math.min(100, value));
  const service = clamp(
    member.service_commission_rate != null ? Number(member.service_commission_rate) : Number(legacy),
  );
  const product = clamp(
    member.product_commission_rate != null ? Number(member.product_commission_rate) : Number(legacy),
  );
  if (service === product) return label("commissionValue", { rate: service });
  return label("splitRates", { service, product });
}

export default function TeamMemberDetailScreen() {
  const { t } = useTranslation();
  const tm = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.teamMember.${key}`, opts) as string,
    [t],
  );
  const tl = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.teamList.${key}`, opts) as string,
    [t],
  );
  const { id, edit: editParam } = useLocalSearchParams<{ id: string; edit?: string }>();
  const router = useRouter();
  const editIntentDone = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const uploadStaffAvatar = useStaffAvatarUpload();
  const [scopeEditOpen, setScopeEditOpen] = useState(false);
  const [scopeForm, setScopeForm] = useState({ location_ids: [] as string[], service_ids: [] as string[] });
  const teamMemberOverlayRestoreRef = useRef({ scopeEditOpen: false });
  const teamMemberOverlaySnapshotRef = useRef(teamMemberOverlayRestoreRef.current);
  teamMemberOverlaySnapshotRef.current = { scopeEditOpen };
  const teamMemberOverlayId = `team-member-overlay:${useId()}`;
  useRestorableScreenOverlay(
    teamMemberOverlayId,
    scopeEditOpen,
    () => {
      teamMemberOverlayRestoreRef.current = { ...teamMemberOverlaySnapshotRef.current };
      setScopeEditOpen(false);
    },
    () => {
      const snap = teamMemberOverlayRestoreRef.current;
      setScopeEditOpen(snap.scopeEditOpen);
    },
  );

  const { data: access } = useApi<TeamAccessPayload>("/api/provider/team-access");
  const canManageTeam =
    access?.is_business_owner === true || access?.can_manage_team === true;
  const canManagePayroll =
    access?.is_business_owner === true || access?.can_manage_payroll === true;
  const isSelf = Boolean(id && access?.staff_id === id);
  const isOwnerViewer = access?.is_business_owner === true;

  const { data: roster } = useApi<StaffMember[]>("/api/provider/staff");
  const reassignCandidates = useMemo(
    () => (roster ?? []).filter((s) => s.is_active && s.id !== id),
    [roster, id],
  );

  const { data: member, loading, error, refresh } = useApi<StaffMember>(
    id ? `/api/provider/staff/${id}` : "",
    { enabled: !!id }
  );
  const { data: services } = useApi<ServiceItem[]>("/api/provider/services");
  const { data: locations } = useApi<LocationItem[]>("/api/provider/locations");
  const { data: shifts, refresh: refreshShifts } = useApi<Shift[]>(
    id ? `/api/provider/staff/${id}/shifts` : "",
    { enabled: !!id }
  );
  const weekStartYmd = useMemo(() => getWeekStartYmd(), []);
  const { data: scheduledShifts, refresh: refreshScheduledShifts } = useApi<ScheduledShift[]>(
    id ? `/api/provider/shifts?week_start=${weekStartYmd}&staff_id=${id}` : "",
    { enabled: !!id },
  );
  const { data: daysOff, refresh: refreshDaysOff } = useApi<DayOff[]>(
    id ? `/api/provider/staff/${id}/days-off` : "",
    { enabled: !!id }
  );
  const { data: bookings, refresh: refreshBookings } = useApi<StaffBooking[]>(
    id ? `/api/provider/staff/${id}/bookings?limit=5` : "",
    { enabled: !!id }
  );
  const { data: weeklyStats } = useApi<WeeklyStat[]>(
    id ? `/api/provider/staff/${id}/stats/weekly` : "",
    { enabled: !!id }
  );
  const { data: payPlanRows } = useApi<{
    data?: {
      pay_model?: string;
      employment_type?: string;
      statutory_mode?: string;
      employment_start_date?: string | null;
      employment_end_date?: string | null;
    }[];
  }>(
    id && (canManagePayroll || isSelf) ? `/api/provider/staff/${id}/pay-plans` : "",
    { enabled: Boolean(id && (canManagePayroll || isSelf)) },
  );
  const latestPayPlan = payPlanRows?.data?.[0];
  const { execute: updateStaff, loading: saving } = useApiMutation("patch");
  const { execute: deleteStaff, loading: deleting } = useApiMutation("delete");
  const { execute: postAction, loading: actionBusy } = useApiMutation("post");

  const visibleLinks = LINK_ITEMS.filter((item) => {
    if (item.id === "permissions" || item.id === "notifications") {
      return isSelf || canManageTeam;
    }
    if (item.id === "schedule" || item.id === "daysOff") {
      return canManageTeam || isSelf;
    }
    if (item.id === "commission" || item.id === "locations") {
      return canManageTeam;
    }
    return true;
  });

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refresh(),
        refreshShifts(),
        refreshScheduledShifts(),
        refreshDaysOff(),
        refreshBookings(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [refresh, refreshShifts, refreshScheduledShifts, refreshDaysOff, refreshBookings]);

  /**
   * Build a per-weekday combined view: real `staff_schedules` rows (custom
   * weekly hours) take precedence; otherwise fall back to inherited
   * location/schedule hours so providers see what customers will book.
   */
  const scheduleSnapshot = useMemo(() => {
    type Row = {
      day: string;
      start_time: string;
      end_time: string;
      kind: "custom" | "inherited-location" | "inherited-schedule";
    };
    const customByDay = new Map<string, Row>();
    for (const shift of shifts ?? []) {
      if (shift.is_working === false) continue;
      if (!shift.start_time || !shift.end_time) continue;
      customByDay.set(shift.day_of_week, {
        day: shift.day_of_week,
        start_time: shift.start_time.substring(0, 5),
        end_time: shift.end_time.substring(0, 5),
        kind: "custom",
      });
    }
    const inheritedByDay = new Map<string, Row>();
    for (const shift of scheduledShifts ?? []) {
      if (shift.source !== "location" && shift.source !== "schedule") continue;
      const [yStr, mStr, dStr] = shift.date.split("-");
      const y = Number(yStr);
      const m = Number(mStr);
      const d = Number(dStr);
      if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) continue;
      const localDate = new Date(y, m - 1, d, 12, 0, 0, 0);
      const dayName = SCHEDULE_DAYS[(localDate.getDay() + 6) % 7];
      if (!dayName) continue;
      const existing = inheritedByDay.get(dayName);
      if (existing && existing.kind === "inherited-schedule") continue;
      inheritedByDay.set(dayName, {
        day: dayName,
        start_time: shift.start_time,
        end_time: shift.end_time,
        kind: shift.source === "location" ? "inherited-location" : "inherited-schedule",
      });
    }
    return SCHEDULE_DAYS.map((day) => customByDay.get(day) ?? inheritedByDay.get(day) ?? null).filter(
      (row): row is Row => row !== null,
    );
  }, [shifts, scheduledShifts]);

  const serviceNames = (services ?? [])
    .filter((svc) => member?.service_ids?.includes(svc.id))
    .map((svc) => svc.title);
  const upcomingDaysOff = (daysOff ?? []).filter((d) => {
    const day = new Date(`${d.date}T12:00:00`);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return day >= today;
  });
  const weeklyBookings = (weeklyStats ?? []).reduce((sum, row) => sum + Number(row.count || 0), 0);


  const openScopeEdit = useCallback(() => {
    if (!member || !canManageTeam) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setScopeForm({
      location_ids: member.locations?.map((l) => l.location_id) ?? [],
      service_ids: member.service_ids?.length ? [...member.service_ids] : [],
    });
    setScopeEditOpen(true);
  }, [member, canManageTeam]);

  const toggleScopeService = useCallback((svcId: string) => {
    setScopeForm((prev) => ({
      ...prev,
      service_ids: prev.service_ids.includes(svcId)
        ? prev.service_ids.filter((x) => x !== svcId)
        : [...prev.service_ids, svcId],
    }));
  }, []);

  const handleSaveScope = useCallback(async () => {
    if (!id || !canManageTeam) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const apply = async (force?: boolean) => {
      const { error: err, errorCode } = await updateStaff(`/api/provider/staff/${id}`, {
        location_ids: scopeForm.location_ids,
        service_ids: scopeForm.service_ids,
        ...(force ? { force: true } : {}),
      });
      if (errorCode === "FUTURE_BOOKINGS_CONFLICT" && !force) {
        alertAfterSheetsHidden(tl("upcomingBookingsTitle"), tl("upcomingBookingsBody"), [
          { text: tl("cancel"), style: "cancel" },
          { text: tl("saveAnyway"), style: "destructive", onPress: () => void apply(true) },
        ]);
        return;
      }
      if (err) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        alertAfterSheetsHidden(tm("errorTitle"), err);
      } else {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setScopeEditOpen(false);
        refresh();
        alertAfterSheetsHidden(tm("updatedTitle"), tm("updatedBody"));
      }
    };
    await apply();
  }, [id, canManageTeam, scopeForm, updateStaff, refresh, tm, tl]);

  const openEdit = useCallback(() => {
    if (!member) return;
    setEditOpen(true);
  }, [member]);

  useEffect(() => {
    if (editParam !== "1") editIntentDone.current = false;
  }, [editParam]);

  useEffect(() => {
    if (editParam !== "1" || editIntentDone.current || !member) return;
    editIntentDone.current = true;
    if (!canManageTeam && !isSelf) return;
    if (member.role === "provider_owner" && !isOwnerViewer && !isSelf) return;
    setEditOpen(true);
  }, [editParam, member, canManageTeam, isSelf, isOwnerViewer]);

  const handleQuickAvatarUpload = useCallback(async () => {
    if (!id || avatarUploading) return;
    if (!canManageTeam && !isSelf) return;
    setAvatarUploading(true);
    try {
      const url = await uploadStaffAvatar();
      if (!url) return;
      const { error: err } = await updateStaff(`/api/provider/staff/${id}`, { avatar_url: url });
      if (err) {
        alertAfterSheetsHidden(tm("errorTitle"), err);
        await refresh();
        return;
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refresh();
    } finally {
      setAvatarUploading(false);
    }
  }, [id, avatarUploading, canManageTeam, isSelf, uploadStaffAvatar, updateStaff, refresh, tm]);

  const handleToggleActive = useCallback(() => {
    if (!member || !canManageTeam) return;
    const newActive = !member.is_active;
    const apply = async (reassignTo?: string) => {
      const { error: err, errorCode } = await updateStaff(`/api/provider/staff/${id}`, {
        is_active: newActive,
        ...(reassignTo ? { reassign_to: reassignTo } : {}),
      });
      if (errorCode === "FUTURE_BOOKINGS_CONFLICT" && newActive === false && !reassignTo) {
        alertAfterSheetsHidden(
          t("web.provider.teamReassign.title"),
          t("web.provider.teamReassign.body", { name: member.name }),
          [
            { text: t("web.provider.teamReassign.cancel"), style: "cancel" },
            ...reassignCandidates.map((s) => ({
              text: s.name,
              onPress: () => void apply(s.id),
            })),
            {
              text: t("web.provider.teamReassign.firstAvailable"),
              style: "destructive",
              onPress: () => void apply("any"),
            },
          ],
        );
        return;
      }
      if (err) alertAfterSheetsHidden(tm("errorTitle"), err);
      else refresh();
    };
    alertAfterSheetsHidden(
      newActive ? tm("activateMember") : tm("deactivateMember"),
      newActive
        ? tm("activateBody", { name: member.name })
        : tm("deactivateBody", { name: member.name }),
      [
        { text: tm("cancel"), style: "cancel" },
        {
          text: newActive ? tm("activate") : tm("deactivate"),
          style: newActive ? "default" : "destructive",
          onPress: () => void apply(),
        },
      ]
    );
  }, [member, id, updateStaff, refresh, canManageTeam]);

  const handleDelete = useCallback(() => {
    if (!member || !canManageTeam) return;
    const apply = async (reassignTo?: string) => {
      const path = reassignTo
        ? `/api/provider/staff/${id}?reassign_to=${encodeURIComponent(reassignTo)}`
        : `/api/provider/staff/${id}`;
      const { error: err, errorCode } = await deleteStaff(path, {});
      if (errorCode === "FUTURE_BOOKINGS_CONFLICT" && !reassignTo) {
        alertAfterSheetsHidden(
          t("web.provider.teamReassign.title"),
          t("web.provider.teamReassign.body", { name: member.name }),
          [
            { text: t("web.provider.teamReassign.cancel"), style: "cancel" },
            ...reassignCandidates.map((s) => ({
              text: s.name,
              onPress: () => void apply(s.id),
            })),
            {
              text: t("web.provider.teamReassign.firstAvailable"),
              style: "destructive",
              onPress: () => void apply("any"),
            },
          ],
        );
        return;
      }
      if (err) alertAfterSheetsHidden(tm("errorTitle"), err);
      else {
        cancelPendingCoordinatorRestore();
        navigateAfterSheetHidden(() => router.back());
      }
    };
    alertAfterSheetsHidden(
      tm("removeTitle"),
      tm("removeBody", { name: member.name }),
      [
        { text: tm("cancel"), style: "cancel" },
        {
          text: tm("remove"),
          style: "destructive",
          onPress: () => void apply(),
        },
      ]
    );
  }, [member, id, deleteStaff, router, canManageTeam]);

  const handleSendInvite = useCallback(async () => {
    if (!id || !member?.email || !canManageTeam) return;
    const res = await api.post<{
      join_url?: string;
      channels?: { email?: boolean; push?: boolean };
    }>(`/api/provider/staff/${id}/invite`, {
      email: member.email,
    });
    if (res.error) {
      const joinUrl =
        res.error.details &&
        typeof res.error.details === "object" &&
        "join_url" in res.error.details &&
        typeof (res.error.details as { join_url?: string }).join_url === "string"
          ? (res.error.details as { join_url: string }).join_url
          : null;
      if (joinUrl) {
        alertAfterSheetsHidden(tm("inviteLinkReady"), tm("inviteLinkBody", { url: joinUrl }));
      } else {
        alertAfterSheetsHidden(tm("errorTitle"), res.error.message ?? tm("inviteFailed"));
      }
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const joinUrl = res.data?.join_url;
    if (joinUrl && !res.data?.channels?.email) {
      alertAfterSheetsHidden(
        tm("inviteLinkReady"),
        tm("inviteLinkBody", { url: joinUrl }),
      );
      return;
    }
    alertAfterSheetsHidden(tm("inviteSentTitle"), tm("inviteSentBody", { email: member.email }));
  }, [id, member?.email, canManageTeam]);

  const handleRevokeInvite = useCallback(() => {
    if (!id || !canManageTeam) return;
    alertAfterSheetsHidden(tm("revokeInviteTitle"), tm("revokeInviteBody", { name: member?.name ?? tm("thisTeamMember") }), [
      { text: tm("cancel"), style: "cancel" },
      {
        text: tm("revoke"),
        style: "destructive",
        onPress: async () => {
          const res = await api.post(`/api/provider/staff/${id}/invite/revoke`, {});
          if (res.error) {
            alertAfterSheetsHidden(tm("errorTitle"), res.error.message ?? tm("revokeFailed"));
            return;
          }
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          alertAfterSheetsHidden(tm("inviteRevokedTitle"), tm("inviteRevokedBody"));
        },
      },
    ]);
  }, [id, member?.name, canManageTeam]);

  const handleResetPassword = useCallback(async () => {
    if (!id || !canManageTeam) return;
    const { error: err } = await postAction(`/api/provider/staff/${id}/reset-password`, {});
    if (err) {
      alertAfterSheetsHidden(tm("errorTitle"), err);
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    alertAfterSheetsHidden(tm("resetSentTitle"), tm("resetSentBody"));
  }, [id, postAction, canManageTeam]);

  if (loading && !member) {
    return (
      <ScreenContainer scrollable={false}>
<ScreenHeader title={tm("title")} showBack />
<LoadingState message={tm("loading")} />
      </ScreenContainer>
    );
  }

  if (error && !member) {
    return (
      <ScreenContainer scrollable={false}>
<ScreenHeader title={tm("title")} showBack />
        <ErrorState message={error} onRetry={refresh} />
      </ScreenContainer>
    );
  }

  if (!member) {
    return (
      <ScreenContainer scrollable={false}>
<ScreenHeader title={tm("title")} showBack />
        <View style={twStyle("flex-1 items-center justify-center p-6")}>
          <Text style={twStyle("text-gray-500")}>{tm("memberNotFound")}</Text>
        </View>
      </ScreenContainer>
    );
  }

  const canOpenEditor =
    (canManageTeam || isSelf) &&
    !(member.role === "provider_owner" && !isOwnerViewer && !isSelf);
  const takesAppointments =
    member.is_service_provider !== false && member.enable_in_online_booking !== false;
  const editMode = isSelf ? "self" : "manager";
  const commissionLabel = profileCommission(member, tm);

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={member.name}
        showBack
        subtitle={member.public_title?.trim() || capitalizeFirst(member.role)}
        rightAction={
          canOpenEditor ? (
            <TouchableOpacity
              onPress={openEdit}
              style={twStyle("rounded-xl bg-gray-100 px-3 py-1.5")}
              accessibilityLabel={tm("editA11y")}
              accessibilityRole="button"
            >
              <Text style={twStyle("text-sm font-semibold text-gray-700")}>{tm("edit")}</Text>
            </TouchableOpacity>
          ) : undefined
        }
      />
      <ScrollView
        style={twStyle("flex-1")}
        contentContainerStyle={{ paddingBottom: 120 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        showsVerticalScrollIndicator={false}
      >
        {/* Avatar & status */}
        <View style={twStyle("items-center px-4 pt-4 pb-6")}>
          <TouchableOpacity
            onPress={() => void handleQuickAvatarUpload()}
            disabled={!canOpenEditor || avatarUploading}
            activeOpacity={0.85}
            accessibilityLabel={tm("changePhotoA11y")}
          >
            <Avatar name={member.name} imageUrl={member.avatar_url ?? undefined} size="xl" />
          </TouchableOpacity>
          <Text style={twStyle("mt-2 text-xl font-bold text-gray-900")}>{member.name}</Text>
          {member.public_title?.trim() ? (
            <Text style={twStyle("mt-0.5 text-sm text-gray-600")}>{member.public_title.trim()}</Text>
          ) : null}
          <Text style={twStyle("mt-0.5 text-sm text-gray-500")}>{capitalizeFirst(member.role)}</Text>
          <View style={twStyle("mt-2 flex-row items-center")}>
            <View
              style={twStyle(`h-2.5 w-2.5 rounded-full ${member.is_active ? "bg-green-500" : "bg-gray-400"}`)}
            />
            <Text style={twStyle("ms-2 text-sm text-gray-600")}>
{member.is_active ? tm("active") : tm("inactive")}
            </Text>
          </View>
        </View>

        {/* Contact & commission info */}
        <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
<Row label={tm("email")} value={member.email} />
          {member.phone ? <Row label={tm("phone")} value={member.phone} /> : null}
          {commissionLabel ? (
            <Row label={tm("commission")} value={commissionLabel} />
          ) : null}
          <Row
            label={tm("takesAppointmentsLabel")}
            value={takesAppointments ? tm("yes") : tm("no")}
          />
          <Row
            label={tm("bookableFromLabel")}
            value={member.bookable_from ?? tm("bookableImmediately")}
          />
          <Row
            label={tm("timeClockLabel")}
            value={member.time_clock_enabled ? tm("enabled") : tm("disabled")}
          />
          <Row label={tm("mobile")} value={member.mobileReady ? tm("mobileReady") : tm("mobileNotReady")} />
        </View>

        <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
          <Text style={twStyle("mb-3 text-sm font-semibold text-gray-900")}>{tm("profileReadiness")}</Text>
          <ChecklistRow
            complete={Boolean(member.avatar_url)}
            label={member.avatar_url ? tm("avatarAdded") : tm("avatarMissing")}
            onPress={canOpenEditor ? () => void handleQuickAvatarUpload() : undefined}
          />
          <ChecklistRow
            complete={Boolean(member.phone)}
            label={member.phone ? tm("phoneAdded") : tm("phoneMissing")}
          />
          <ChecklistRow
            complete={(member.locations ?? []).length > 0}
            label={(member.locations ?? []).length > 0 ? tm("locationsAssigned") : tm("locationsMissing")}
            onPress={canManageTeam ? openScopeEdit : undefined}
          />
          <ChecklistRow
            complete={(member.service_ids ?? []).length > 0}
            label={(member.service_ids ?? []).length > 0 ? tm("servicesAssigned") : tm("servicesMissing")}
            onPress={canManageTeam ? openScopeEdit : undefined}
          />
        </View>

        <TouchableOpacity
          style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}
          onPress={canManageTeam ? openScopeEdit : undefined}
          disabled={!canManageTeam}
          activeOpacity={canManageTeam ? 0.85 : 1}
          accessibilityRole={canManageTeam ? "button" : "text"}
          accessibilityLabel={
            canManageTeam ? `${tm("workSetup")}, ${tm("editA11y")}` : tm("workSetup")
          }
        >
          <Text style={twStyle("mb-3 text-sm font-semibold text-gray-900")}>{tm("workSetup")}</Text>
          <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-gray-400")}>{tm("locations")}</Text>
          {(member.locations ?? []).length > 0 ? (
            <View style={twStyle("mt-2 flex-row flex-wrap")}>
              {(member.locations ?? []).map((loc) => (
                <View key={loc.location_id} style={twStyle("mb-2 me-2 rounded-full bg-gray-100 px-3 py-1.5")}>
                  <Text style={twStyle("text-xs font-medium text-gray-700")}>
                    {loc.location_name || tm("locationFallback")}
                    {loc.is_primary ? tm("primarySuffix") : ""}
                  </Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={twStyle("mt-1 text-sm text-gray-500")}>{tm("allLocationsOrUnassigned")}</Text>
          )}
          <Text style={twStyle("mt-3 text-xs font-semibold uppercase tracking-wide text-gray-400")}>{tm("services")}</Text>
          {serviceNames.length > 0 ? (
            <View style={twStyle("mt-2 flex-row flex-wrap")}>
              {serviceNames.slice(0, 8).map((name) => (
                <View key={name} style={twStyle("mb-2 me-2 rounded-full bg-indigo-50 px-3 py-1.5")}>
                  <Text style={twStyle("text-xs font-medium text-indigo-700")}>{name}</Text>
                </View>
              ))}
              {serviceNames.length > 8 ? (
                <Text style={twStyle("mt-1 text-xs text-gray-500")}>{tm("moreServices", { count: serviceNames.length - 8 })}</Text>
              ) : null}
            </View>
          ) : (
            <Text style={twStyle("mt-1 text-sm text-gray-500")}>{tm("noSpecificServices")}</Text>
          )}
        </TouchableOpacity>

        {(canManagePayroll || isSelf) && latestPayPlan ? (
          <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
            <Text style={twStyle("text-sm font-semibold text-gray-900")}>{tm("payPlanSummary")}</Text>
            <Text style={twStyle("mt-1 text-sm text-gray-600 capitalize")}>
              {(latestPayPlan.pay_model ?? "commission_only").replace(/_/g, " ")}
              {latestPayPlan.employment_type ? ` · ${latestPayPlan.employment_type.replace(/_/g, " ")}` : ""}
            </Text>
            <Text style={twStyle("mt-1 text-xs text-gray-500")}>
              {latestPayPlan.employment_type === "contractor"
                ? "PAYE and UIF are not calculated. A payslip is created after the pay run is approved."
                : latestPayPlan.statutory_mode === "none"
                  ? "PAYE and UIF are not calculated for this pay plan."
                  : latestPayPlan.statutory_mode === "manual"
                    ? "PAYE and UIF are entered on the pay-run draft."
                    : latestPayPlan.employment_type === "apprentice"
                      ? "PAYE and UIF use the same calculation as an employee. No learnership allowance is applied."
                      : "PAYE is an estimate and UIF is the employee contribution."}
              {latestPayPlan.employment_end_date
                ? latestPayPlan.employment_type === "contractor"
                  ? ` Contract ends ${String(latestPayPlan.employment_end_date).slice(0, 10)}. Pay in that period is limited to those dates.`
                  : ` Employment ends ${String(latestPayPlan.employment_end_date).slice(0, 10)}. Salary in that period is limited to the employment dates.`
                : ""}
            </Text>
            <Text style={twStyle("mt-2 text-xs text-gray-500")}>{tm("payPlanEditHint")}</Text>
          </View>
        ) : null}

        {canManageTeam ? (
          <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-2")}>
            <TouchableOpacity
              style={twStyle("flex-row items-center rounded-xl px-3 py-3")}
              onPress={handleSendInvite}
              disabled={actionBusy || !member.email}
              accessibilityLabel={tm("sendInviteA11y")}
              accessibilityRole="button"
            >
              <Ionicons name="mail-outline" size={18} color="#374151" />
              <Text style={twStyle("ms-2 flex-1 text-sm font-medium text-gray-800")}>
                {tm("sendInvite")}
              </Text>
            </TouchableOpacity>
            <View style={twStyle("mx-2 h-px bg-gray-100")} />
            <TouchableOpacity
              style={twStyle("flex-row items-center rounded-xl px-3 py-3")}
              onPress={handleRevokeInvite}
              disabled={actionBusy}
              accessibilityLabel={tm("revokeInviteA11y")}
              accessibilityRole="button"
            >
              <Ionicons name="close-circle-outline" size={18} color="#b91c1c" />
              <Text style={twStyle("ms-2 flex-1 text-sm font-medium text-red-700")}>
                {tm("revokeInvite")}
              </Text>
            </TouchableOpacity>
            <View style={twStyle("mx-2 h-px bg-gray-100")} />
            <TouchableOpacity
              style={twStyle("flex-row items-center rounded-xl px-3 py-3")}
              onPress={handleResetPassword}
              disabled={actionBusy || !member.email}
              accessibilityLabel={tm("sendPasswordResetA11y")}
              accessibilityRole="button"
            >
              <Ionicons name="key-outline" size={18} color="#374151" />
              <Text style={twStyle("ms-2 flex-1 text-sm font-medium text-gray-800")}>
                {tm("sendPasswordReset")}
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {/* Quick actions */}
        <View style={twStyle("mx-4 mb-4")}>
          <Text style={twStyle("mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400 px-1")}>
            {tm("manage")}
          </Text>
          <View style={twStyle("rounded-2xl border border-gray-100 bg-white overflow-hidden")}>
            {visibleLinks.map((item, i) => (
              <TouchableOpacity
                key={item.id}
                style={twStyle(
                  `flex-row items-center px-4 py-3.5 ${i < visibleLinks.length - 1 ? "border-b border-gray-50" : ""}`
                )}
                onPress={() => {
                  if (item.openScope) {
                    openScopeEdit();
                    return;
                  }
                  if (item.useId && id && item.route) {
                    navigateAfterSheetHidden(() => {
                      router.push(`${item.route}/${id}` as never);
                    });
                  } else if (item.passStaffId && id && item.route) {
                    navigateAfterSheetHidden(() => {
                      router.push(`${item.route}?${item.passStaffId}=${id}` as never);
                    });
                  } else if (item.route) {
                    navigateAfterSheetHidden(() => {
                      router.push(item.route as never);
                    });
                  }
                }}
                accessibilityLabel={tm(item.labelKey)}
                accessibilityRole="button"
              >
                <View style={twStyle("me-3 h-9 w-9 items-center justify-center rounded-xl bg-gray-50")}>
                  <Ionicons name={item.icon} size={20} color="#374151" />
                </View>
                <Text style={twStyle("flex-1 text-base text-gray-900")}>{tm(item.labelKey)}</Text>
                <DirectionalIcon name="chevron-forward" size={18} color="#d1d5db" />
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
          <View style={twStyle("flex-row items-center justify-between")}>
            <Text style={twStyle("text-sm font-semibold text-gray-900")}>{tm("scheduleSnapshot")}</Text>
            <Text style={twStyle("text-xs text-gray-500")}>{tm("bookingsThisWeek", { count: weeklyBookings })}</Text>
          </View>
          {scheduleSnapshot.length === 0 ? (
            <Text style={twStyle("mt-2 text-sm text-gray-500")}>{tm("noWeeklyShifts")}</Text>
          ) : (
            scheduleSnapshot.map((row) => (
              <View
                key={`${row.day}-${row.kind}`}
                style={twStyle("mt-3 flex-row items-center")}
              >
                <Text style={twStyle("w-24 text-sm font-medium text-gray-700")}>{t(`provider.mobile.screens.staffSchedule.days.${row.day}`)}</Text>
                <Text style={twStyle("text-sm text-gray-600")}>
                  {row.start_time} - {row.end_time}
                </Text>
                {row.kind !== "custom" ? (
                  <View
                    style={twStyle("ms-2 rounded-full bg-emerald-50 px-2 py-0.5")}
                    accessibilityLabel={
                      row.kind === "inherited-location"
                        ? tm("inheritedLocationA11y")
                        : tm("inheritedScheduleA11y")
                    }
                  >
                    <Text style={twStyle("text-[10px] font-semibold text-emerald-700")}>
                      {row.kind === "inherited-location" ? tm("inheritedBadge") : tm("scheduleBadge")}
                    </Text>
                  </View>
                ) : null}
              </View>
            ))
          )}
          {scheduleSnapshot.some((row) => row.kind !== "custom") ? (
            <Text style={twStyle("mt-3 text-[11px] leading-4 text-emerald-700")}>
              {tm("inheritedHint")}
            </Text>
          ) : null}
          <TouchableOpacity
            onPress={() =>
              navigateAfterSheetHidden(() => {
                router.push(`/(app)/(tabs)/more/staff-schedule?staffId=${id}` as never);
              })
            }
            style={twStyle("mt-4 flex-row items-center justify-center rounded-xl bg-indigo-50 py-3")}
          >
            <Ionicons name="calendar-outline" size={16} color="#4f46e5" />
            <Text style={twStyle("ms-2 text-sm font-semibold text-indigo-700")}>{tm("editShifts")}</Text>
          </TouchableOpacity>
        </View>

        <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
          <View style={twStyle("flex-row items-center justify-between")}>
            <Text style={twStyle("text-sm font-semibold text-gray-900")}>{tm("timeOffHistory")}</Text>
            <TouchableOpacity
              onPress={() =>
                navigateAfterSheetHidden(() => {
                  router.push(`/(app)/(tabs)/more/days-off?staffId=${id}` as never);
                })
              }
            >
              <Text style={twStyle("text-xs font-semibold text-indigo-600")}>{tm("manage")}</Text>
            </TouchableOpacity>
          </View>
          {upcomingDaysOff.slice(0, 4).map((day) => (
            <View key={day.id} style={twStyle("mt-3 flex-row items-start")}>
              <Ionicons name="sunny-outline" size={16} color="#d97706" style={{ marginTop: 1 }} />
              <View style={twStyle("ms-2 flex-1")}>
                <Text style={twStyle("text-sm font-medium text-gray-800")}>
                  {new Date(`${day.date}T12:00:00`).toLocaleDateString(undefined, {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                  })}
                </Text>
                {day.reason || day.type ? (
                  <Text style={twStyle("text-xs text-gray-500")}>{day.reason || day.type}</Text>
                ) : null}
              </View>
            </View>
          ))}
          {upcomingDaysOff.length === 0 ? (
            <Text style={twStyle("mt-2 text-sm text-gray-500")}>{tm("noUpcomingDaysOff")}</Text>
          ) : null}
        </View>

        <View style={twStyle("mx-4 mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
          <Text style={twStyle("mb-2 text-sm font-semibold text-gray-900")}>{tm("recentBookings")}</Text>
          {(bookings ?? []).slice(0, 5).map((booking) => (
            <TouchableOpacity
              key={booking.id}
              onPress={() =>
                navigateAfterSheetHidden(() => {
                  router.push(`/(app)/(tabs)/more/bookings/${booking.id}` as never);
                })
              }
              style={twStyle("border-t border-gray-50 py-3")}
            >
              <View style={twStyle("flex-row items-center justify-between")}>
                <Text style={twStyle("text-sm font-semibold text-gray-900")}>
{booking.customer_name || tm("customerFallback")}
                </Text>
                <Text style={twStyle("text-xs text-gray-500")}>{booking.status}</Text>
              </View>
              <Text style={twStyle("mt-0.5 text-xs text-gray-500")}>
                {new Date(booking.scheduled_at).toLocaleString()} · {(booking.service_names ?? []).join(", ") || tm("serviceFallback")}
              </Text>
            </TouchableOpacity>
          ))}
          {(bookings ?? []).length === 0 ? (
            <Text style={twStyle("text-sm text-gray-500")}>{tm("noBookingHistory")}</Text>
          ) : null}
        </View>

        {/* Active/inactive toggle */}
        {canManageTeam ? (
        <View style={twStyle("mx-4 mb-3")}>
          <TouchableOpacity
            style={twStyle(
              `flex-row items-center justify-center rounded-2xl border py-3.5 ${
                member.is_active ? "border-amber-200 bg-amber-50" : "border-green-200 bg-green-50"
              }`
            )}
            onPress={handleToggleActive}
            disabled={saving}
            accessibilityLabel={member.is_active ? tm("deactivateMember") : tm("activateMember")}
            accessibilityRole="button"
          >
            <Ionicons
              name={member.is_active ? "pause-circle-outline" : "play-circle-outline"}
              size={20}
              color={member.is_active ? "#d97706" : "#16a34a"}
            />
            <Text
              style={twStyle(`ms-2 font-semibold ${member.is_active ? "text-amber-700" : "text-green-700"}`)}
            >
              {member.is_active ? tm("deactivateMember") : tm("activateMember")}
            </Text>
          </TouchableOpacity>
        </View>
        ) : null}

        {/* Delete */}
        {canManageTeam ? (
        <View style={twStyle("mx-4 mb-6")}>
          <TouchableOpacity
            style={twStyle("flex-row items-center justify-center rounded-2xl border border-red-200 bg-red-50 py-3.5")}
            onPress={handleDelete}
            disabled={deleting}
            accessibilityLabel={tm("removeA11y")}
            accessibilityRole="button"
          >
            <Ionicons name="trash-outline" size={18} color="#dc2626" />
            <Text style={twStyle("ms-2 font-semibold text-red-700")}>
              {tm("removeFromTeam")}
            </Text>
          </TouchableOpacity>
        </View>
        ) : null}
      </ScrollView>


      <BottomSheet
        visible={scopeEditOpen}
        onClose={() => setScopeEditOpen(false)}
        title={tl("editTitle", { name: member?.name ?? tl("teamMemberFallback") })}
        snapHeight="auto"
      >
        {locations && locations.length > 0 ? (
          <>
            <Text style={twStyle("mb-1 mt-2 text-sm font-medium text-gray-700")}>{tl("locations")}</Text>
            <View style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50")}>
              {locations.map((loc, i) => {
                const isSelected = scopeForm.location_ids.includes(loc.id);
                return (
                  <TouchableOpacity
                    key={loc.id}
                    style={twStyle(
                      `flex-row items-center px-4 py-3 ${i < locations.length - 1 ? "border-b border-gray-100" : ""}`,
                    )}
                    onPress={() =>
                      setScopeForm((p) => ({
                        ...p,
                        location_ids: isSelected
                          ? p.location_ids.filter((x) => x !== loc.id)
                          : [...p.location_ids, loc.id],
                      }))
                    }
                  >
                    <Ionicons
                      name={isSelected ? "checkbox" : "square-outline"}
                      size={20}
                      color={isSelected ? "#6366f1" : "#9ca3af"}
                    />
                    <Text style={twStyle("ms-3 text-sm text-gray-900")}>{loc.name}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </>
        ) : null}
        {services && services.length > 0 ? (
          <>
            <Text style={twStyle("mb-1 mt-2 text-sm font-medium text-gray-700")}>{tl("assignServicesShort")}</Text>
            <View style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50")}>
              {services.map((svc, i) => {
                const isSelected = scopeForm.service_ids.includes(svc.id);
                return (
                  <TouchableOpacity
                    key={svc.id}
                    style={twStyle(
                      `flex-row items-center px-4 py-3 ${i < services.length - 1 ? "border-b border-gray-100" : ""}`,
                    )}
                    onPress={() => toggleScopeService(svc.id)}
                  >
                    <Ionicons
                      name={isSelected ? "checkbox" : "square-outline"}
                      size={20}
                      color={isSelected ? "#6366f1" : "#9ca3af"}
                    />
                    <Text style={twStyle("ms-3 text-sm text-gray-900")}>{svc.title}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </>
        ) : null}
        <ActionButton label={tl("saveChanges")} onPress={() => void handleSaveScope()} loading={saving} />
      </BottomSheet>

      <StaffProfileEditSheet
        visible={editOpen}
        onClose={() => setEditOpen(false)}
        member={{
          id: member.id,
          name: member.name,
          email: member.email,
          phone: member.phone,
          avatar_url: member.avatar_url,
          role: member.role,
          commission_rate: member.commission_rate,
          commission_percentage: member.commission_percentage,
        }}
        mode={editMode}
        isBusinessOwnerRow={member.role === "provider_owner"}
        isOwnerViewer={isOwnerViewer}
        canManagePayroll={canManagePayroll}
        onSaved={() => void refresh()}
      />
    </ScreenContainer>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={twStyle("flex-row py-2")}>
      <Text style={twStyle("w-24 text-sm text-gray-500")}>{label}</Text>
      <Text style={twStyle("flex-1 text-sm text-gray-900")} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function ChecklistRow({
  complete,
  label,
  onPress,
}: {
  complete: boolean;
  label: string;
  onPress?: () => void;
}) {
  const row = (
    <>
      <View
        style={twStyle(
          `mt-0.5 h-5 w-5 items-center justify-center rounded-full ${
            complete ? "bg-green-100" : "bg-amber-100"
          }`,
        )}
      >
        <Ionicons
          name={complete ? "checkmark" : "alert-outline"}
          size={13}
          color={complete ? "#16a34a" : "#d97706"}
        />
      </View>
      <Text style={twStyle(`ms-2 flex-1 text-sm ${complete ? "text-gray-700" : "text-amber-700"}`)}>
        {label}
      </Text>
      {onPress ? <DirectionalIcon name="chevron-forward" size={16} color="#d1d5db" /> : null}
    </>
  );
  if (onPress) {
    return (
      <TouchableOpacity style={twStyle("mb-2 flex-row items-start")} onPress={onPress}>
        {row}
      </TouchableOpacity>
    );
  }
  return <View style={twStyle("mb-2 flex-row items-start")}>{row}</View>;
}

