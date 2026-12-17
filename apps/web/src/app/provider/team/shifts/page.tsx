"use client";
import { useTranslation } from "@beautonomi/i18n";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { providerApi } from "@/lib/provider-portal/api";
import type { Shift, TeamMember } from "@/lib/provider-portal/types";
import { PageHeader } from "@/components/provider/PageHeader";
import { SectionCard } from "@/components/provider/SectionCard";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronLeft, ChevronRight, Plus, Pencil, Trash2 } from "lucide-react";
import { ShiftCreateEditDialog } from "./components/ShiftCreateEditDialog";
import { toast } from "sonner";
import { getDefaultMoneyLocale } from "@beautonomi/utils";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";
import { addDaysToYmd, formatDateYmd, getDayInTz, resolveTz } from "@/lib/dates/provider-tz";

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Sunday of the salon’s current week, at local noon so the calendar day does not shift. */
function salonWeekStart(timeZone: string | null | undefined): Date {
  const tz = resolveTz(timeZone);
  const today = formatDateYmd(new Date(), tz);
  const sunday = addDaysToYmd(today, -getDayInTz(new Date(), tz));
  return new Date(`${sunday}T12:00:00`);
}

function salonTodayYmd(timeZone: string | null | undefined): string {
  return formatDateYmd(new Date(), resolveTz(timeZone));
}

export default function ProviderShifts() {
  const { t } = useTranslation();
  const { provider } = useProviderPortal();
  const weekMoved = useRef(false);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [weekStart, setWeekStart] = useState(() => salonWeekStart(null));
  const [selectedShift, setSelectedShift] = useState<Shift | null>(null);
  const [selectedMember, setSelectedMember] = useState<TeamMember | null>(null);
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);

  const loadData = useCallback(async () => {
    try {
      setIsLoading(true);
      const [shiftsData, members] = await Promise.all([
        providerApi.listShifts(formatLocalDate(weekStart)),
        providerApi.listTeamMembers(),
      ]);
      setShifts(shiftsData);
      setTeamMembers(members);
    } catch (error) {
      console.error("Failed to load shifts:", error);
      toast.error(t("web.provider.shiftsPage.failedToLoad"));
    } finally {
      setIsLoading(false);
    }
  }, [weekStart]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (weekMoved.current) return;
    setWeekStart(salonWeekStart(provider?.timezone));
  }, [provider?.timezone]);

  const navigateWeek = (direction: "prev" | "next") => {
    weekMoved.current = true;
    const newDate = new Date(weekStart);
    newDate.setDate(newDate.getDate() + (direction === "next" ? 7 : -7));
    setWeekStart(newDate);
  };

  const goToToday = () => {
    weekMoved.current = true;
    setWeekStart(salonWeekStart(provider?.timezone));
  };

  const getWeekDays = () => {
    const days: Date[] = [];
    for (let i = 0; i < 7; i++) {
      const date = new Date(weekStart);
      date.setDate(date.getDate() + i);
      days.push(date);
    }
    return days;
  };

  const getShiftsForMemberAndDay = (memberId: string, date: string): Shift[] => {
    return shifts.filter(
      (shift) => shift.team_member_id === memberId && shift.date === date
    );
  };

  const handleAddShift = (memberId?: string, date?: string) => {
    setSelectedShift(null);
    setSelectedMember(memberId ? teamMembers.find((m) => m.id === memberId) || null : null);
    setSelectedDate(date || "");
    setIsCreateDialogOpen(true);
  };

  const handleEditShift = (shift: Shift) => {
    setSelectedShift(shift);
    setSelectedMember(teamMembers.find((m) => m.id === shift.team_member_id) || null);
    setSelectedDate(shift.date);
    setIsCreateDialogOpen(true);
  };

  const handleDeleteShift = async (shift: Shift) => {
    if (shift.source === "schedule") {
      toast.error(t("web.provider.shiftsPage.scheduleOnly"));
      return;
    }
    if (shift.source === "location") {
      toast.error(t("web.provider.shiftsPage.locationInherit"));
      return;
    }
    try {
      await providerApi.deleteShift(shift.id);
      toast.success(t("web.provider.shiftsPage.deleted"));
      loadData();
    } catch {
      toast.error(t("web.provider.shiftsPage.deleteFailed"));
    }
  };

  const handleSaveShift = async (formData: {
    teamMemberId: string;
    date: string;
    startTime: string;
    endTime: string;
    isRepeating: boolean;
    repeatPattern: string;
    repeatEndDate: string;
    repeatEndsAfter: string;
    isAlternating: boolean;
    alternatingWeek: string;
  }) => {
    const isRecurring = formData.isRepeating || formData.isAlternating;
    const recurringPattern: Record<string, unknown> = {};
    if (isRecurring) {
      recurringPattern.pattern = formData.isAlternating ? "biweekly" : formData.repeatPattern;
      if (formData.repeatEndDate) recurringPattern.end_date = formData.repeatEndDate;
      if (formData.repeatEndsAfter) recurringPattern.ends_after = Number(formData.repeatEndsAfter);
    }
    if (formData.isAlternating) {
      recurringPattern.type = "alternating";
      recurringPattern.alternating_week = formData.alternatingWeek;
    }

    try {
      if (
        selectedShift &&
        selectedShift.source !== "schedule" &&
        selectedShift.source !== "location"
      ) {
        await providerApi.updateShift(selectedShift.id, {
          date: formData.date,
          start_time: formData.startTime,
          end_time: formData.endTime,
          is_recurring: isRecurring,
          recurring_pattern: isRecurring ? recurringPattern : null,
        });
        toast.success(t("web.provider.shiftsPage.updated"));
      } else {
        await providerApi.createShift({
          team_member_id: formData.teamMemberId,
          date: formData.date,
          start_time: formData.startTime,
          end_time: formData.endTime,
          is_recurring: isRecurring,
          recurring_pattern: isRecurring ? recurringPattern : null,
        });
        toast.success(t("web.provider.shiftsPage.created"));
      }
      setIsCreateDialogOpen(false);
      setSelectedShift(null);
      setSelectedMember(null);
      setSelectedDate("");
      loadData();
    } catch {
      toast.error(selectedShift ? t("web.provider.shiftsPage.updateFailed") : t("web.provider.shiftsPage.createFailed"));
    }
  };

  const weekDays = getWeekDays();

  return (
    <div>
      <PageHeader
        title={t("web.provider.breadcrumb.scheduledShifts")}
        subtitle={t("web.provider.shiftsPage.subtitle")}
        primaryAction={{
          label: t("web.provider.shiftsPage.addShift"),
          onClick: () => handleAddShift(),
          icon: <Plus className="w-4 h-4 me-2" />,
        }}
      />

      <div className="mt-4 mb-2 bg-indigo-50 border border-indigo-200 rounded-lg p-4">
        <p className="text-sm text-indigo-800">
          <strong>{t("web.provider.shiftsPage.howTitle")}</strong> {t("web.provider.shiftsPage.howBody")}
        </p>
        <div className="flex flex-wrap items-center gap-4 mt-2 text-xs text-indigo-700">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block w-3 h-3 rounded bg-primary/10 border border-primary/20" /> {t("web.provider.shiftsPage.legendDate")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block w-3 h-3 rounded bg-blue-50 border border-blue-200" /> {t("web.provider.shiftsPage.legendWeekly")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block w-3 h-3 rounded bg-emerald-50 border border-emerald-200" /> {t("web.provider.shiftsPage.legendInherited")}
          </span>
          <span>{t("web.provider.shiftsPage.repeatingHint")}</span>
        </div>
      </div>

      {/* Week Navigation */}
      <SectionCard className="mb-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" onClick={() => navigateWeek("prev")}>
              <ChevronLeft className="w-4 h-4" />
            </Button>
            <Button variant="outline" onClick={goToToday}>
              {t("web.provider.common.dateRange.today")}
            </Button>
            <Button variant="outline" size="icon" onClick={() => navigateWeek("next")}>
              <ChevronRight className="w-4 h-4" />
            </Button>
            <span className="ms-4 font-medium">
              {weekDays[0].toLocaleDateString(getDefaultMoneyLocale(), { month: "short", day: "numeric" })} -{" "}
              {weekDays[6].toLocaleDateString(getDefaultMoneyLocale(), { month: "short", day: "numeric", year: "numeric" })}
            </span>
          </div>
        </div>
      </SectionCard>

      {/* Shifts Table */}
      {isLoading ? (
        <SectionCard>
          <Skeleton className="h-64 w-full" />
        </SectionCard>
      ) : teamMembers.length === 0 ? (
        <SectionCard className="p-12 text-center">
          <p className="text-gray-600 mb-4">{t("web.provider.shiftsPage.noTeamMembers")}</p>
          <Button variant="outline" onClick={() => window.location.href = "/provider/team/members"}>
            {t("web.provider.shiftsPage.addTeamMembers")}
          </Button>
        </SectionCard>
      ) : (
        <SectionCard className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("web.provider.shiftsPage.teamMember")}</TableHead>
                  {weekDays.map((day, index) => (
                    <TableHead key={index} className="text-center min-w-[120px]">
                      <div className="flex flex-col">
                        <span className="text-xs text-gray-500">
                          {day.toLocaleDateString(getDefaultMoneyLocale(), { weekday: "short" })}
                        </span>
                        <span className="font-medium">
                          {day.toLocaleDateString(getDefaultMoneyLocale(), { day: "numeric", month: "short" })}
                        </span>
                      </div>
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {teamMembers.map((member) => (
                  <TableRow key={member.id}>
                    <TableCell className="font-medium">{member.name}</TableCell>
                    {weekDays.map((day, dayIndex) => {
                      const dateStr = formatLocalDate(day);
                      const dayShifts = getShiftsForMemberAndDay(member.id, dateStr);
                      return (
                        <TableCell key={dayIndex} className="text-center p-1">
                          {dayShifts.length > 0 ? (
                            <div className="flex flex-col items-center gap-1">
                              {dayShifts.map((shift) => {
                                const isSchedule = shift.source === "schedule";
                                const isLocation = shift.source === "location";
                                const isInherited = isSchedule || isLocation;
                                const badgeClass = isLocation
                                  ? "bg-emerald-50 text-emerald-700 border-emerald-200 text-xs"
                                  : isSchedule
                                    ? "bg-blue-50 text-blue-700 border-blue-200 text-xs"
                                    : "bg-primary/10 text-primary border-primary/20 text-xs";
                                const editTitle = isLocation
                                  ? t("web.provider.shiftsPage.inheritTitle")
                                  : isSchedule
                                    ? t("web.provider.shiftsPage.overrideTitle")
                                    : t("web.provider.shiftsPage.editShift");
                                return (
                                  <div
                                    key={`${shift.id}-${shift.date}`}
                                    className="flex items-center justify-center gap-1"
                                    title={
                                      isLocation
                                        ? t("web.provider.shiftsPage.inheritHours")
                                        : isSchedule
                                          ? t("web.provider.shiftsPage.inheritWeekly")
                                          : undefined
                                    }
                                  >
                                    <Badge variant="outline" className={badgeClass}>
                                      {shift.start_time} - {shift.end_time}
                                      {isLocation ? ` · ${t("web.provider.shiftsPage.inherited")}` : ""}
                                    </Badge>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-5 w-5"
                                      onClick={() => handleEditShift(shift)}
                                      title={editTitle}
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </Button>
                                    {!isInherited && (
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-5 w-5 text-red-400 hover:text-red-600"
                                        onClick={() => handleDeleteShift(shift)}
                                        title={t("web.provider.shiftsPage.deleteShift")}
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </Button>
                                    )}
                                  </div>
                                );
                              })}
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-5 w-5 opacity-40 hover:opacity-100"
                                onClick={() => handleAddShift(member.id, dateStr)}
                                title={t("web.provider.shiftsPage.addAnother")}
                              >
                                <Plus className="w-3 h-3" />
                              </Button>
                            </div>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleAddShift(member.id, dateStr)}
                            >
                              <Plus className="w-4 h-4" />
                            </Button>
                          )}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </SectionCard>
      )}

      <ShiftCreateEditDialog
        open={isCreateDialogOpen}
        onOpenChange={setIsCreateDialogOpen}
        shift={selectedShift}
        member={selectedMember}
        date={selectedDate || salonTodayYmd(provider?.timezone)}
        members={teamMembers}
        onSave={handleSaveShift}
      />
    </div>
  );
}
