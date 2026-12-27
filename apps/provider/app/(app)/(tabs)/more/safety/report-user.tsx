import { useCallback, useEffect, useRef, useState } from "react";
import {
  Text,
  TextInput,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  ScrollView,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import { AppKeyboardAvoidingView as KeyboardAvoidingView } from "@/components/AppKeyboardAvoidingView";
import * as Haptics from "expo-haptics";
import { useTranslation } from "@beautonomi/i18n";
import { useLocalSearchParams } from "expo-router";
import { api } from "@/lib/api-client";
import { getApiErrorMessage } from "@/lib/api-error";
import { Colors } from "@/constants/colors";
import { TrustScreenShell } from "@/components/safety/TrustScreenShell";
import { useSafetyStackBack } from "@/lib/provider-tab-navigation";
import { useScreenTracking } from "@/hooks/useScreenTracking";
import { trackUserReportSubmitted } from "@/lib/analytics";
import { openUrlAfterSheetsHidden, alertAfterSheetsHidden  } from "@/lib/after-modal-settled";

const REASONS = ["harassment", "threats", "scam", "no_show_or_payment", "other"] as const;
type Source = "booking" | "conversation" | "name_only";

type BookingCandidate = {
  booking_id: string;
  perspective: "as_customer" | "as_provider";
  title: string;
  scheduled_at: string | null;
  service_title: string | null;
  booking_number: string | null;
};

type ConversationCandidate = {
  conversation_id: string;
  perspective: "as_customer" | "as_provider";
  title: string;
  last_message_at: string | null;
  preview: string | null;
};

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function labelOf(parts: Array<string | null | undefined>): string {
  return parts.map((part) => part?.trim()).filter((part): part is string => Boolean(part)).join(" · ");
}

function routeParam(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? raw.trim() : "";
}

export default function ReportUserScreen() {
  useScreenTracking("Report user");
  const { t } = useTranslation();
  const params = useLocalSearchParams<{ bookingId?: string | string[]; conversationId?: string | string[] }>();
  const presetBookingId = routeParam(params.bookingId);
  const presetConversationId = routeParam(params.conversationId);
  const handleBack = useSafetyStackBack();
  const ru = useCallback(
    (key: string) =>
      t(`provider.mobile.screens.reportUser.${key}`, {
        defaultValue: t(`customer.mobile.screens.reportUser.${key}`),
      }) as string,
    [t],
  );
  const flow = useCallback((key: string) => ru(`flow.${key}`), [ru]);

  const [bookings, setBookings] = useState<BookingCandidate[]>([]);
  const [conversations, setConversations] = useState<ConversationCandidate[]>([]);
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [presetMissing, setPresetMissing] = useState(false);
  const [presetNotice, setPresetNotice] = useState<"not_on_account" | "no_person" | "">("");
  const chosePerson = useRef(false);
  const [source, setSource] = useState<Source | "">(
    presetBookingId ? "booking" : presetConversationId ? "conversation" : "",
  );
  const [selectedId, setSelectedId] = useState(presetBookingId || presetConversationId);
  const [subjectName, setSubjectName] = useState("");
  const [subjectDetail, setSubjectDetail] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const params = new URLSearchParams();
      if (presetBookingId) params.set("bookingId", presetBookingId);
      if (presetConversationId) params.set("conversationId", presetConversationId);
      const query = params.toString();
      const res = await api.get<{
        bookings: BookingCandidate[];
        conversations: ConversationCandidate[];
        booking_notice?: "not_on_account" | "no_person" | null;
        conversation_notice?: "not_on_account" | "no_person" | null;
      }>(query ? `/api/me/safety/report-candidates?${query}` : "/api/me/safety/report-candidates");
      if (cancelled) return;
      if (res.error) {
        setLoadFailed(true);
        setLoadingPeople(false);
        return;
      }
      const nextBookings = res.data?.bookings ?? [];
      const nextConversations = res.data?.conversations ?? [];
      setBookings(nextBookings);
      setConversations(nextConversations);
      if (chosePerson.current) {
        setLoadingPeople(false);
        return;
      }
      const markMissing = (notice: "not_on_account" | "no_person" | null | undefined) => {
        setPresetMissing(true);
        setPresetNotice(notice === "no_person" ? "no_person" : "not_on_account");
        setSelectedId("");
        setSource("");
      };
      if (presetBookingId && nextBookings.some((row) => row.booking_id === presetBookingId)) {
        setSource("booking");
        setSelectedId(presetBookingId);
        setPresetNotice("");
      } else if (presetConversationId && nextConversations.some((row) => row.conversation_id === presetConversationId)) {
        setSource("conversation");
        setSelectedId(presetConversationId);
        setPresetNotice("");
      } else if (presetBookingId) {
        markMissing(res.data?.booking_notice);
      } else if (presetConversationId) {
        markMissing(res.data?.conversation_notice);
      }
      setLoadingPeople(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [presetBookingId, presetConversationId]);

  const canSubmit =
    REASONS.includes(reasonCode as (typeof REASONS)[number]) &&
    description.trim().length >= 10 &&
    ((source === "booking" && selectedId.length > 0) ||
      (source === "conversation" && selectedId.length > 0) ||
      (source === "name_only" && subjectName.trim().length >= 2 && subjectDetail.trim().length >= 2));

  const handleSubmit = async () => {
    if (!canSubmit || submitting || !source) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setSubmitting(true);
    try {
      const payload: Record<string, string> = {
        report_type: "safety_report_user",
        description: description.trim(),
        reason_code: reasonCode,
        identity_source: source,
      };
      if (source === "booking") payload.booking_id = selectedId;
      if (source === "conversation") payload.conversation_id = selectedId;
      if (source === "name_only") {
        payload.subject_name = subjectName.trim();
        payload.subject_detail = subjectDetail.trim();
      }
      const res = await api.post<{ id?: string }>("/api/reports", payload);
      if (res.error) {
        alertAfterSheetsHidden(ru("submitFailedTitle"), getApiErrorMessage(res.error, ru("submitFailedFallback")));
        return;
      }
      trackUserReportSubmitted("safety_report_user");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      alertAfterSheetsHidden(ru("submittedTitle"), ru("submittedBody"), [{ text: t("common.ok"), onPress: handleBack }]);
    } catch (e) {
      alertAfterSheetsHidden(
        t("customer.mobile.screens.authLogin.errorTitle"),
        e instanceof Error ? e.message : ru("submitGenericError"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const selectedBooking = bookings.find((row) => row.booking_id === selectedId);
  const selectedConversation = conversations.find((row) => row.conversation_id === selectedId);

  return (
    <KeyboardAvoidingView style={styles.root} behavior="padding" keyboardVerticalOffset={Platform.OS === "ios" ? 64 : 0}>
      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <TrustScreenShell title={ru("title")} breadcrumbSegment={ru("breadcrumb")} />
        <Text style={styles.intro}>{flow("intro")}</Text>
        <View style={styles.emergency}>
          <Text style={styles.emergencyText}>{flow("emergency")}</Text>
          <TouchableOpacity onPress={() => void openUrlAfterSheetsHidden("tel:112")} accessibilityRole="button">
            <Text style={styles.emergencyLink}>{t("customer.mobile.screens.safetyHub.emergencyCallAction")}</Text>
          </TouchableOpacity>
        </View>
        {presetNotice === "no_person" ? (
          <Text style={styles.warn}>{flow("noSeparateAccount")}</Text>
        ) : presetMissing ? (
          <Text style={styles.warn}>{flow("notOnAccount")}</Text>
        ) : null}
        {loadFailed ? <Text style={styles.warn}>{flow("loadFailed")}</Text> : null}

        <Text style={styles.label}>{flow("whoTitle")}</Text>
        <View style={styles.choiceRow}>
          {(
            [
              ["booking", "fromBooking"],
              ["conversation", "fromMessage"],
              ["name_only", "nameOnly"],
            ] as const
          ).map(([value, key]) => (
            <TouchableOpacity
              key={value}
              style={[styles.choice, source === value && styles.choiceOn]}
              onPress={() => {
                chosePerson.current = true;
                setSource(value);
                setSelectedId("");
                setPresetMissing(false);
                setPresetNotice("");
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: source === value }}
            >
              <Text style={[styles.choiceText, source === value && styles.choiceTextOn]}>{flow(key)}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {loadingPeople && source !== "name_only" ? <ActivityIndicator color={Colors.primary} style={{ marginBottom: 12 }} /> : null}

        {source === "name_only" ? (
          <>
            <Text style={styles.label}>{flow("nameLabel")}</Text>
            <TextInput
              style={styles.input}
              value={subjectName}
              onChangeText={setSubjectName}
              placeholder={flow("namePlaceholder")}
              accessibilityLabel={flow("nameLabel")}
            />
            <Text style={styles.label}>{flow("detailLabel")}</Text>
            <TextInput
              style={styles.input}
              value={subjectDetail}
              onChangeText={setSubjectDetail}
              placeholder={flow("detailPlaceholder")}
              accessibilityLabel={flow("detailLabel")}
            />
          </>
        ) : null}

        {source === "booking" && selectedBooking ? (
          <View style={styles.selected}>
            <Text style={styles.selectedText}>
              {labelOf([
                selectedBooking.title,
                formatWhen(selectedBooking.scheduled_at),
                selectedBooking.service_title,
                selectedBooking.booking_number ? `#${selectedBooking.booking_number}` : null,
              ])}
            </Text>
            <TouchableOpacity onPress={() => setSelectedId("")} accessibilityRole="button">
              <Text style={styles.link}>{flow("changePerson")}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
        {source === "conversation" && selectedConversation ? (
          <View style={styles.selected}>
            <Text style={styles.selectedText}>
              {labelOf([
                selectedConversation.title,
                formatWhen(selectedConversation.last_message_at),
                selectedConversation.preview,
              ])}
            </Text>
            <TouchableOpacity onPress={() => setSelectedId("")} accessibilityRole="button">
              <Text style={styles.link}>{flow("changePerson")}</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {source === "booking" && !selectedId && !loadingPeople ? (
          bookings.length === 0 ? (
            <Text style={styles.hint}>{flow("emptyBookings")}</Text>
          ) : (
            bookings.map((row) => (
              <TouchableOpacity key={row.booking_id} style={styles.person} onPress={() => setSelectedId(row.booking_id)} accessibilityRole="button">
                <Text style={styles.kicker}>{flow(row.perspective === "as_provider" ? "yourClient" : "yourVisit")}</Text>
                <Text style={styles.personTitle}>
                  {labelOf([row.title, formatWhen(row.scheduled_at), row.service_title, row.booking_number ? `#${row.booking_number}` : null])}
                </Text>
              </TouchableOpacity>
            ))
          )
        ) : null}
        {source === "conversation" && !selectedId && !loadingPeople ? (
          conversations.length === 0 ? (
            <Text style={styles.hint}>{flow("emptyMessages")}</Text>
          ) : (
            conversations.map((row) => (
              <TouchableOpacity key={row.conversation_id} style={styles.person} onPress={() => setSelectedId(row.conversation_id)} accessibilityRole="button">
                <Text style={styles.kicker}>{flow(row.perspective === "as_provider" ? "yourClient" : "yourVisit")}</Text>
                <Text style={styles.personTitle}>{labelOf([row.title, formatWhen(row.last_message_at), row.preview])}</Text>
              </TouchableOpacity>
            ))
          )
        ) : null}

        <Text style={styles.label}>{flow("whatTitle")}</Text>
        <View style={styles.choiceRow}>
          {REASONS.map((reason) => (
            <TouchableOpacity
              key={reason}
              style={[styles.choice, reasonCode === reason && styles.choiceOn]}
              onPress={() => setReasonCode(reason)}
              accessibilityRole="button"
              accessibilityState={{ selected: reasonCode === reason }}
            >
              <Text style={[styles.choiceText, reasonCode === reason && styles.choiceTextOn]}>{flow(`reason.${reason}`)}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <Text style={styles.label}>{ru("descriptionLabel")}</Text>
        <TextInput
          style={[styles.input, styles.textArea]}
          value={description}
          onChangeText={setDescription}
          placeholder={ru("descriptionPlaceholder")}
          multiline
          maxLength={2000}
          textAlignVertical="top"
          accessibilityLabel={ru("descriptionLabel")}
        />

        <TouchableOpacity
          style={[styles.primaryBtn, !canSubmit && styles.primaryBtnDisabled]}
          onPress={() => void handleSubmit()}
          disabled={!canSubmit || submitting}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canSubmit || submitting }}
        >
          {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryBtnText}>{ru("submit")}</Text>}
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Colors.gray[50] },
  scrollContent: { padding: 16, paddingBottom: 40 },
  intro: { fontSize: 15, lineHeight: 22, color: Colors.gray[700], marginBottom: 12 },
  emergency: { backgroundColor: "#FEF2F2", borderColor: "#FECACA", borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 16 },
  emergencyText: { color: "#7F1D1D", fontSize: 14, lineHeight: 20 },
  emergencyLink: { marginTop: 8, color: "#B91C1C", fontWeight: "700" },
  warn: { color: "#92400E", fontSize: 13, marginBottom: 12 },
  label: { fontSize: 14, fontWeight: "600", color: Colors.gray[800], marginBottom: 6, marginTop: 4 },
  hint: { fontSize: 13, color: Colors.gray[500], marginBottom: 12 },
  choiceRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 14 },
  choice: { borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 999, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: "#fff" },
  choiceOn: { borderColor: Colors.primary, backgroundColor: "#FFF0F6" },
  choiceText: { fontSize: 14, color: Colors.gray[800] },
  choiceTextOn: { color: "#9D174D", fontWeight: "600" },
  input: {
    borderWidth: 1,
    borderColor: Colors.gray[200],
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    backgroundColor: "#fff",
    marginBottom: 12,
  },
  textArea: { minHeight: 120, paddingTop: 12 },
  person: { borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 12, padding: 12, backgroundColor: "#fff", marginBottom: 8 },
  kicker: { fontSize: 11, fontWeight: "700", color: Colors.gray[500], textTransform: "uppercase" },
  personTitle: { marginTop: 4, fontSize: 15, fontWeight: "600", color: Colors.gray[900] },
  selected: { borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 12, padding: 12, backgroundColor: Colors.gray[50], marginBottom: 12 },
  selectedText: { fontSize: 15, fontWeight: "600", color: Colors.gray[900] },
  link: { marginTop: 8, color: Colors.primary, fontWeight: "600" },
  primaryBtn: { marginTop: 8, backgroundColor: Colors.primary, borderRadius: 12, paddingVertical: 14, alignItems: "center" },
  primaryBtnDisabled: { opacity: 0.5 },
  primaryBtnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
});
