"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, Loader2, Phone } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "@beautonomi/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { FetchError, fetcher } from "@/lib/http/fetcher";
import {
  SAFETY_REPORT_REASONS,
  SAFETY_REPORT_SOURCES,
  buildContextualUserReportPayload,
  canSubmitContextualUserReport,
  formatReportCandidateLabel,
  reportCandidatesPath,
  type SafetyReportSource,
} from "@/lib/safety/report-user-payload";
import AccountPageFrame from "../../components/account-page-frame";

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

export default function ReportUserPageClient() {
  const { t } = useTranslation();
  const searchParams = useSearchParams();
  const presetBookingId = searchParams.get("bookingId") ?? "";
  const presetConversationId = searchParams.get("conversationId") ?? "";
  const flow = useCallback((key: string) => t(`customer.mobile.screens.reportUser.flow.${key}`) as string, [t]);
  const ru = useCallback((key: string) => t(`customer.mobile.screens.reportUser.${key}`) as string, [t]);

  const [bookings, setBookings] = useState<BookingCandidate[]>([]);
  const [conversations, setConversations] = useState<ConversationCandidate[]>([]);
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [presetMissing, setPresetMissing] = useState(false);
  const [presetNotice, setPresetNotice] = useState<"not_on_account" | "no_person" | "">("");
  const chosePerson = useRef(false);
  const [source, setSource] = useState<SafetyReportSource | "">(
    presetBookingId ? "booking" : presetConversationId ? "conversation" : "",
  );
  const [selectedId, setSelectedId] = useState(presetBookingId || presetConversationId);
  const [subjectName, setSubjectName] = useState("");
  const [subjectDetail, setSubjectDetail] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetcher.get<{
          data: {
            bookings: BookingCandidate[];
            conversations: ConversationCandidate[];
            booking_notice?: "not_on_account" | "no_person" | null;
            conversation_notice?: "not_on_account" | "no_person" | null;
          };
        }>(reportCandidatesPath(presetBookingId, presetConversationId));
        if (cancelled) return;
        const nextBookings = res.data?.bookings ?? [];
        const nextConversations = res.data?.conversations ?? [];
        setBookings(nextBookings);
        setConversations(nextConversations);
        if (chosePerson.current) return;
        const markMissing = (notice: "not_on_account" | "no_person" | null | undefined) => {
          setPresetMissing(true);
          setPresetNotice(notice === "no_person" ? "no_person" : "not_on_account");
          setSelectedId("");
          setSource("");
        };
        if (presetBookingId) {
          const match = nextBookings.find((row) => row.booking_id === presetBookingId);
          if (match) {
            setSource("booking");
            setSelectedId(match.booking_id);
            setPresetNotice("");
          } else {
            markMissing(res.data?.booking_notice);
          }
        } else if (presetConversationId) {
          const match = nextConversations.find((row) => row.conversation_id === presetConversationId);
          if (match) {
            setSource("conversation");
            setSelectedId(match.conversation_id);
            setPresetNotice("");
          } else {
            markMissing(res.data?.conversation_notice);
          }
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoadingPeople(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [presetBookingId, presetConversationId]);

  const selectedLabel = useMemo(() => {
    if (source === "booking") {
      const row = bookings.find((item) => item.booking_id === selectedId);
      if (!row) return "";
      return formatReportCandidateLabel([
        row.title,
        formatWhen(row.scheduled_at),
        row.service_title,
        row.booking_number ? `#${row.booking_number}` : null,
      ]);
    }
    if (source === "conversation") {
      const row = conversations.find((item) => item.conversation_id === selectedId);
      if (!row) return "";
      return formatReportCandidateLabel([row.title, formatWhen(row.last_message_at), row.preview]);
    }
    return "";
  }, [bookings, conversations, selectedId, source]);

  const canSubmit = canSubmitContextualUserReport({
    reasonCode,
    description,
    source,
    bookingId: source === "booking" ? selectedId : null,
    conversationId: source === "conversation" ? selectedId : null,
    subjectName,
    subjectDetail,
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !canSubmit || !source) return;
    setSubmitting(true);
    try {
      await fetcher.post(
        "/api/reports",
        buildContextualUserReportPayload({
          reasonCode,
          description,
          source,
          bookingId: selectedId,
          conversationId: selectedId,
          subjectName,
          subjectDetail,
        }),
      );
      setSubmitted(true);
    } catch (error) {
      toast.error(ru("submitFailedTitle"), {
        description: error instanceof FetchError && error.message ? error.message : ru("submitFailedFallback"),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const parents = [{ label: t("customer.mobile.screens.safetyHub.title") as string, href: "/account-settings/safety" }];

  if (submitted) {
    return (
      <AccountPageFrame title={ru("title")} backHref="/account-settings/safety" parents={parents}>
        <div className="rounded-2xl border border-green-100 bg-green-50 p-6 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-green-600" aria-hidden />
          <h2 className="mt-3 text-lg font-semibold text-gray-900">{ru("submittedTitle")}</h2>
          <p className="mt-1 text-sm text-gray-700">{ru("submittedBody")}</p>
          <Button asChild className="mt-4 min-h-11 w-full sm:w-auto bg-[#FF0077] hover:bg-[#D60565]">
            <Link href="/account-settings/safety">{t("customer.mobile.screens.safetyHub.title")}</Link>
          </Button>
        </div>
      </AccountPageFrame>
    );
  }

  const list = source === "booking" ? bookings : source === "conversation" ? conversations : [];

  return (
    <AccountPageFrame title={ru("title")} subtitle={flow("intro")} backHref="/account-settings/safety" parents={parents}>
      <div className="rounded-xl border border-red-200 bg-red-50 p-4">
        <p className="text-sm leading-relaxed text-red-900">{flow("emergency")}</p>
        <a
          href="tel:112"
          className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-lg bg-red-600 px-4 font-semibold text-white hover:bg-red-700"
        >
          <Phone className="h-4 w-4" aria-hidden />
          {flow("callEmergency")}
        </a>
      </div>

      <form onSubmit={(e) => void submit(e)} className="space-y-5 rounded-2xl border border-gray-100 bg-white p-4 sm:p-6">
        {presetNotice === "no_person" ? (
          <p className="text-sm text-amber-800">{flow("noSeparateAccount")}</p>
        ) : presetMissing ? (
          <p className="text-sm text-amber-800">{flow("notOnAccount")}</p>
        ) : null}
        {loadFailed ? <p className="text-sm text-amber-800">{flow("loadFailed")}</p> : null}

        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold text-gray-900">{flow("whoTitle")}</legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {SAFETY_REPORT_SOURCES.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={source === option}
                onClick={() => {
                  chosePerson.current = true;
                  setSource(option);
                  setSelectedId("");
                  setPresetMissing(false);
                  setPresetNotice("");
                }}
                className={`min-h-11 rounded-xl border px-3 py-2 text-sm font-medium ${
                  source === option ? "border-[#FF0077] bg-[#FFF0F6] text-[#9D174D]" : "border-gray-200 text-gray-800"
                }`}
              >
                {flow(option === "booking" ? "fromBooking" : option === "conversation" ? "fromMessage" : "nameOnly")}
              </button>
            ))}
          </div>
        </fieldset>

        {loadingPeople && source !== "name_only" ? (
          <p className="text-sm text-gray-500">{flow("loadingPeople")}</p>
        ) : null}

        {source === "name_only" ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="report-name">{flow("nameLabel")}</Label>
              <Input
                id="report-name"
                value={subjectName}
                onChange={(e) => setSubjectName(e.target.value)}
                placeholder={flow("namePlaceholder")}
                className="min-h-11 text-base sm:text-sm"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="report-detail">{flow("detailLabel")}</Label>
              <Input
                id="report-detail"
                value={subjectDetail}
                onChange={(e) => setSubjectDetail(e.target.value)}
                placeholder={flow("detailPlaceholder")}
                className="min-h-11 text-base sm:text-sm"
              />
            </div>
          </div>
        ) : null}

        {source === "booking" || source === "conversation" ? (
          <div className="space-y-2">
            {selectedId && selectedLabel ? (
              <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                <p className="text-sm font-medium text-gray-900">{selectedLabel}</p>
                <button
                  type="button"
                  className="mt-2 text-sm font-medium text-[#FF0077] underline"
                  onClick={() => setSelectedId("")}
                >
                  {flow("changePerson")}
                </button>
              </div>
            ) : list.length === 0 && !loadingPeople ? (
              <p className="text-sm text-gray-600">{flow(source === "booking" ? "emptyBookings" : "emptyMessages")}</p>
            ) : (
              <ul className="space-y-2">
                {source === "booking"
                  ? bookings.map((row) => {
                      const label = formatReportCandidateLabel([
                        row.title,
                        formatWhen(row.scheduled_at),
                        row.service_title,
                        row.booking_number ? `#${row.booking_number}` : null,
                      ]);
                      return (
                        <li key={row.booking_id}>
                          <button
                            type="button"
                            onClick={() => setSelectedId(row.booking_id)}
                            className="w-full rounded-xl border border-gray-200 px-3 py-3 text-left hover:border-[#FF0077]"
                          >
                            <span className="block text-xs font-medium uppercase tracking-wide text-gray-500">
                              {flow(row.perspective === "as_provider" ? "yourClient" : "yourVisit")}
                            </span>
                            <span className="mt-1 block text-sm font-medium text-gray-900">{label}</span>
                          </button>
                        </li>
                      );
                    })
                  : conversations.map((row) => {
                      const label = formatReportCandidateLabel([row.title, formatWhen(row.last_message_at), row.preview]);
                      return (
                        <li key={row.conversation_id}>
                          <button
                            type="button"
                            onClick={() => setSelectedId(row.conversation_id)}
                            className="w-full rounded-xl border border-gray-200 px-3 py-3 text-left hover:border-[#FF0077]"
                          >
                            <span className="block text-xs font-medium uppercase tracking-wide text-gray-500">
                              {flow(row.perspective === "as_provider" ? "yourClient" : "yourVisit")}
                            </span>
                            <span className="mt-1 block text-sm font-medium text-gray-900">{label}</span>
                          </button>
                        </li>
                      );
                    })}
              </ul>
            )}
          </div>
        ) : null}

        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold text-gray-900">{flow("whatTitle")}</legend>
          <div className="flex flex-wrap gap-2">
            {SAFETY_REPORT_REASONS.map((reason) => (
              <button
                key={reason}
                type="button"
                aria-pressed={reasonCode === reason}
                onClick={() => setReasonCode(reason)}
                className={`min-h-11 rounded-full border px-3 text-sm ${
                  reasonCode === reason ? "border-[#FF0077] bg-[#FFF0F6] text-[#9D174D]" : "border-gray-200 text-gray-800"
                }`}
              >
                {flow(`reason.${reason}`)}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="space-y-1.5">
          <Label htmlFor="report-description">{ru("descriptionLabel")}</Label>
          <Textarea
            id="report-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={ru("descriptionPlaceholder")}
            rows={5}
            maxLength={2000}
            className="text-base sm:text-sm"
          />
        </div>
        <Button
          type="submit"
          disabled={!canSubmit || submitting}
          className="min-h-11 w-full sm:w-auto bg-[#FF0077] hover:bg-[#D60565]"
        >
          {submitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : ru("submit")}
        </Button>
      </form>
    </AccountPageFrame>
  );
}
