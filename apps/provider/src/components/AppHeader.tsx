import { useRef, useState } from "react";
import { View, Text, TouchableOpacity, Platform, Modal, Pressable } from "react-native";
import { useRouter, usePathname } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useResponsive } from "@/hooks/useResponsive";
import * as Haptics from "expo-haptics";
import { BeautonomiLogo } from "@/components/ui/BeautonomiLogo";
import { LocationSwitcher } from "@/components/ui/LocationSwitcher";
import { ProviderOrgSwitcher } from "@/components/ProviderOrgSwitcher";
import { ProviderNotificationsDropdown } from "@/components/ProviderNotificationsDropdown";
import { useProvider } from "@/providers/ProviderContext";
import { useNotificationsCount } from "@/providers/NotificationsCountContext";
import { isProviderChatThreadPath } from "@/lib/provider-chat-routes";
import { actionSheetAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";
import { cancelPendingCoordinatorRestore } from "@/lib/sheet-coordinator";
import { useRestorableScreenOverlay } from "@/hooks/useRestorableScreenOverlay";

const QUICK_ACTION_ITEMS: { label: string; route: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { label: "New Appointment", route: "/(app)/(tabs)/bookings/new", icon: "calendar-outline" },
  { label: "New Client", route: "/(app)/(tabs)/clients", icon: "person-add-outline" },
  { label: "New Sale", route: "/(app)/(tabs)/more/walk-in-sale", icon: "cart-outline" },
  { label: "Explore post", route: "/(app)/(tabs)/more/explore-posts", icon: "camera-outline" },
];

export function AppHeader() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const { screenPadding } = useResponsive();
  const { provider } = useProvider();
  const showLocationSwitcher = (provider?.locations?.length ?? 0) > 0;
  const [quickActionsVisible, setQuickActionsVisible] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const headerOverlayOpen = quickActionsVisible || notificationsOpen;
  const headerOverlayRestoreRef = useRef({ quickActionsVisible: false, notificationsOpen: false });
  const headerOverlaySnapshotRef = useRef(headerOverlayRestoreRef.current);
  headerOverlaySnapshotRef.current = { quickActionsVisible, notificationsOpen };
  useRestorableScreenOverlay(
    "app-header-overlay",
    headerOverlayOpen,
    () => {
      headerOverlayRestoreRef.current = { ...headerOverlaySnapshotRef.current };
      setQuickActionsVisible(false);
      setNotificationsOpen(false);
    },
    () => {
      const snap = headerOverlayRestoreRef.current;
      setQuickActionsVisible(snap.quickActionsVisible);
      setNotificationsOpen(snap.notificationsOpen);
    },
  );
  // Bell badge counts only notification rows — the dropdown it opens contains
  // only notifications, so "Mark all read" must always clear this badge. Chat
  // unreads keep their own badge on the Chats tab; the OS icon badge still
  // uses the unified total.
  const { notificationUnread: unreadCount } = useNotificationsCount();

  // Hide global brand chrome on chat threads so the composer gets full vertical space.
  if (isProviderChatThreadPath(pathname)) return null;
  const showNotificationBadge = unreadCount > 0;

  const iconSize = 22;
  const iconColor = "#374151";
  const hitSlop = { top: 10, bottom: 10, left: 10, right: 10 };

  function openQuickActions() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (Platform.OS === "ios" && !Platform.isPad) {
      const options = ["Cancel", ...QUICK_ACTION_ITEMS.map((i) => i.label)];
      actionSheetAfterSheetsHidden(
        { options, cancelButtonIndex: 0 },
        (buttonIndex) => {
          if (buttonIndex > 0 && buttonIndex <= QUICK_ACTION_ITEMS.length) {
            cancelPendingCoordinatorRestore();
            navigateAfterSheetHidden(() => {
              router.push(QUICK_ACTION_ITEMS[buttonIndex - 1].route as never);
            });
          }
        }
      );
      return;
    }
    setQuickActionsVisible(true);
  }

  function closeQuickActions() {
    setQuickActionsVisible(false);
  }

  function pickQuickAction(route: string) {
    closeQuickActions();
    navigateAfterSheetHidden(() => {
      router.push(route as never);
    });
  }

  return (
    <View
      style={{
        paddingTop: insets.top,
        paddingBottom: 10,
        paddingHorizontal: screenPadding,
        backgroundColor: "#ffffff",
        borderBottomWidth: 1,
        borderBottomColor: "#f3f4f6",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          minHeight: 44,
        }}
      >
        {/* Logo */}
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, gap: 8 }}>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              navigateAfterSheetHidden(() => {
                router.push("/(app)/(tabs)/dashboard" as never);
              });
            }}
            hitSlop={hitSlop}
            accessibilityLabel="Beautonomi logo, go to dashboard"
            accessibilityRole="button"
          >
            <BeautonomiLogo size={28} />
          </TouchableOpacity>
          <ProviderOrgSwitcher variant="header" />
        </View>

        {/* Right: search, notification, quick action, location */}
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              navigateAfterSheetHidden(() => {
                router.push("/(app)/search" as never);
              });
            }}
            hitSlop={hitSlop}
            accessibilityLabel="Search clients, appointments, services"
            accessibilityRole="button"
            style={{ marginEnd: Platform.OS === "web" ? 16 : 12 }}
          >
            <Ionicons name="search-outline" size={iconSize} color={iconColor} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              setNotificationsOpen(true);
            }}
            hitSlop={hitSlop}
            accessibilityLabel={showNotificationBadge ? `${unreadCount} unread notifications` : "Notifications"}
            accessibilityRole="button"
            style={{ position: "relative", marginEnd: Platform.OS === "web" ? 16 : 12 }}
          >
            <Ionicons name="notifications-outline" size={iconSize} color={iconColor} />
            {showNotificationBadge && (
              <View
                style={{
                  position: "absolute",
                  top: -4,
                  right: -4,
                  minWidth: 18,
                  height: 18,
                  borderRadius: 9,
                  backgroundColor: "#ef4444",
                  alignItems: "center",
                  justifyContent: "center",
                  paddingHorizontal: 4,
                }}
              >
                <Text
                  style={{ color: "#fff", fontSize: 10, fontWeight: "700" }}
                  numberOfLines={1}
                >
                  {unreadCount > 99 ? "99+" : unreadCount}
                </Text>
              </View>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            onPress={openQuickActions}
            hitSlop={hitSlop}
            accessibilityLabel="Quick actions menu"
            accessibilityRole="button"
            style={showLocationSwitcher ? undefined : { marginEnd: Platform.OS === "web" ? 16 : 12 }}
          >
            <Ionicons name="add-circle-outline" size={iconSize} color={iconColor} />
          </TouchableOpacity>
          {showLocationSwitcher && (
            <View style={{ marginStart: 4, flexShrink: 0, maxWidth: "42%" }}>
              <LocationSwitcher />
            </View>
          )}
        </View>
      </View>

      {/* Quick actions dropdown (web + iPad where ActionSheet may not show) */}
      <ProviderNotificationsDropdown
        visible={notificationsOpen}
        onClose={() => setNotificationsOpen(false)}
        onSeeAll={() => {
          navigateAfterSheetHidden(() => {
            router.push("/(app)/(tabs)/more/notifications" as never);
          });
        }}
      />

      <Modal
        visible={quickActionsVisible}
        transparent
        animationType="fade"
        onRequestClose={closeQuickActions}
      >
        <Pressable
          style={{ flex: 1, justifyContent: "flex-start", alignItems: "flex-end", paddingTop: insets.top + 54, paddingEnd: 16 }}
          onPress={closeQuickActions}
        >
          <Pressable
            style={{
              backgroundColor: "#fff",
              borderRadius: 12,
              minWidth: 220,
              shadowColor: "#000",
              shadowOffset: { width: 0, height: 4 },
              shadowOpacity: 0.15,
              shadowRadius: 12,
              elevation: 8,
              overflow: "hidden",
            }}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={{ paddingVertical: 6 }}>
              {QUICK_ACTION_ITEMS.map((item) => (
                <TouchableOpacity
                  key={item.route}
                  onPress={() => pickQuickAction(item.route)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingVertical: 12,
                    paddingHorizontal: screenPadding,
                  }}
                  activeOpacity={0.7}
                >
                  <Ionicons name={item.icon} size={20} color="#374151" style={{ marginEnd: 12 }} />
                  <Text style={{ fontSize: 15, color: "#111827", fontWeight: "500" }}>{item.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}
