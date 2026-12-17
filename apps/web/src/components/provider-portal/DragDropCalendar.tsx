"use client";

/**
 * Enhanced Drag & Drop Calendar System
 * 
 * Phase 3 enhancements:
 * - Ghost preview while dragging
 * - Real-time pre-drop validation (green/red state)
 * - Snap indicator lines
 * - Keyboard accessibility (arrow keys + enter)
 * 
 * @module components/provider-portal/DragDropCalendar
 */

import React, { useState, useCallback, useEffect } from "react";
import { cn } from "@/lib/utils";
import {
  AlertCircle,
  Clock,
  User,
  ArrowRight,
  AlertTriangle,
  Check,
  X
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";


import { format, addMinutes } from "date-fns";
import { toast } from "sonner";
import { fetcher } from "@/lib/http/fetcher";
import { useTranslation } from "@beautonomi/i18n";
import type { Appointment, AvailabilityBlockDisplay, TeamMember, TimeBlock } from "@/lib/provider-portal/types";
import { 
  isMangomintModeEnabled, 
  canPlace, 
  toMangomintAppointment,
  toMangomintBlock,
  availabilityDisplayToMangomintBlock,
  snapToIncrement,
  timeToMinutes,
  minutesToTime,
  type MangomintAppointment,
  type MangomintBlock
} from "@/lib/scheduling/mangomintAdapter";

interface DragState {
  appointment: Appointment;
  originalDate: string;
  originalTime: string;
  originalStaffId: string;
}

interface DropTarget {
  date: string;
  time: string;
  staffId: string;
}

interface RescheduleConfirmation {
  appointment: Appointment;
  newDate: string;
  newTime: string;
  newStaffId: string;
  newStaffName: string;
}

/** Validation result for pre-drop visualization */
interface ValidationResult {
  valid: boolean;
  reason?: string;
  conflictsWith?: string[];
}

interface DragDropContextValue {
  isDragging: boolean;
  dragState: DragState | null;
  dropTarget: DropTarget | null;
  /** Real-time validation state for current drop target */
  validationState: ValidationResult | null;
  /** Snap time for current drag position */
  snapTime: string | null;
  startDrag: (appointment: Appointment) => void;
  updateDropTarget: (target: DropTarget | null) => void;
  endDrag: () => void;
  confirmReschedule: () => void;
  cancelReschedule: () => void;
  /** Move appointment with keyboard */
  moveWithKeyboard: (direction: "up" | "down" | "left" | "right") => void;
  /** Focused appointment for keyboard navigation */
  focusedAppointmentId: string | null;
  setFocusedAppointmentId: (id: string | null) => void;
}

// Create context for drag-drop state
const DragDropContext = React.createContext<DragDropContextValue | null>(null);

export function useDragDrop() {
  const { t } = useTranslation();
  const context = React.useContext(DragDropContext);
  if (!context) {
    throw new Error(t("web.provider.portal.dragDropCalendar.useDragDropError"));
  }
  return context;
}

/** Optional drag-drop context for use in components that may render with or without DragDropProvider (e.g. mobile view). */
export function useOptionalDragDrop(): DragDropContextValue | null {
  return React.useContext(DragDropContext);
}

interface DragDropProviderProps {
  children: React.ReactNode;
  teamMembers: TeamMember[];
  /** All appointments for conflict checking */
  allAppointments?: Appointment[];
  /** Time blocks for conflict checking */
  timeBlocks?: TimeBlock[];
  /** Availability + staff-unavailability overlays (same rules as public booking blocks) */
  availabilityBlocks?: AvailabilityBlockDisplay[];
  /** Whether to enable conflict validation (Mangomint mode) */
  enableConflictValidation?: boolean;
  /** Location operating hours for boundary validation on drag-drop */
  locationOperatingHours?: Record<string, { open: string; close: string; closed?: boolean }> | null;
  onReschedule: (
    appointmentId: string,
    newDate: string,
    newTime: string,
    newStaffId: string
  ) => Promise<void>;
}

export function DragDropProvider({
  children,
  teamMembers,
  allAppointments = [],
  timeBlocks = [],
  availabilityBlocks = [],
  enableConflictValidation = isMangomintModeEnabled(),
  locationOperatingHours,
  onReschedule,
}: DragDropProviderProps) {
  const { t } = useTranslation();
  const [allowDoubleBooking, setAllowDoubleBooking] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [rescheduleConfirmation, setRescheduleConfirmation] = useState<RescheduleConfirmation | null>(null);
  const [isRescheduling, setIsRescheduling] = useState(false);
  const [_conflictError, setConflictError] = useState<string | null>(null);
  const [validationState, setValidationState] = useState<ValidationResult | null>(null);
  const [snapTime, setSnapTime] = useState<string | null>(null);
  const [focusedAppointmentId, setFocusedAppointmentId] = useState<string | null>(null);
  
  // Time increment for snapping (15 min default)
  const timeIncrement = 15;

  const dragStateRef = React.useRef<DragState | null>(null);
  dragStateRef.current = dragState;
  const dropTargetRef = React.useRef<DropTarget | null>(null);
  dropTargetRef.current = dropTarget;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetcher.get<{ data?: { allowDoubleBooking?: boolean } }>(
          "/api/provider/settings/appointments",
        );
        if (!cancelled) setAllowDoubleBooking(res.data?.allowDoubleBooking === true);
      } catch {
        if (!cancelled) setAllowDoubleBooking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const startDrag = useCallback((appointment: Appointment) => {
    const next: DragState = {
      appointment,
      originalDate: appointment.scheduled_date,
      originalTime: appointment.scheduled_time,
      originalStaffId: appointment.team_member_id,
    };
    dragStateRef.current = next;
    setDragState(next);
    setIsDragging(true);
    setConflictError(null);
    setValidationState(null);
  }, []);

  // Check if placement is valid using canPlace()
  const validatePlacement = useCallback((
    appointment: Appointment,
    target: DropTarget
  ): { valid: boolean; reason?: string } => {
    if (!enableConflictValidation) {
      return { valid: true };
    }

    // Convert appointments to Mangomint format for conflict checking
    const mangomintAppointments: MangomintAppointment[] = allAppointments
      .filter(apt => apt.id !== appointment.id) // Exclude the appointment being moved
      .filter(apt => apt.scheduled_date === target.date) // Same day only
      .map(apt => toMangomintAppointment(apt));

    // Convert time blocks + availability / staff-unavailability overlays
    const houseCall = appointment.location_type === "at_home";
    const fromTimeBlocks: MangomintBlock[] = timeBlocks
      .filter((block) => block.date === target.date)
      .filter((block) => !block.team_member_id || block.team_member_id === target.staffId)
      .filter((block) => !houseCall || !block.location_id)
      .map((block) => toMangomintBlock(block));
    const fromAvailability: MangomintBlock[] = availabilityBlocks
      .filter((b) => b.date === target.date)
      .filter((b) => !b.team_member_id || b.team_member_id === target.staffId)
      .filter((b) => {
        if (!houseCall) return true;
        if (b._source === "staff_unavailability" || b._source === "booking_hold") return true;
        return !b.location_id;
      })
      .map((b) => availabilityDisplayToMangomintBlock(b));
    const mangomintBlocks: MangomintBlock[] = [...fromTimeBlocks, ...fromAvailability];

    // Resolve staff working hours for the drop target
    const targetMember = teamMembers.find((m) => m.id === target.staffId);
    const staffWh = targetMember?.working_hours ?? null;

    const result = canPlace(
      {
        startTime: target.time,
        durationMinutes: appointment.duration_minutes,
        staffId: target.staffId,
      },
      {
        date: target.date,
        time: target.time,
        staffId: target.staffId,
      },
      mangomintAppointments,
      mangomintBlocks,
      {
        allowDoubleBooking,
        locationOperatingHours: houseCall ? undefined : locationOperatingHours ?? undefined,
        staffWorkingHours: staffWh ?? undefined,
      }
    );

    return result;
  }, [enableConflictValidation, allAppointments, timeBlocks, availabilityBlocks, teamMembers, locationOperatingHours, allowDoubleBooking]);

  const updateDropTarget = useCallback((target: DropTarget | null) => {
    dropTargetRef.current = target;
    setDropTarget(target);
    setConflictError(null);

    const currentDrag = dragStateRef.current;
    // Real-time validation when drop target changes (use ref so touch-drag works on the
    // same frame as startDrag before React re-renders).
    if (target && currentDrag && enableConflictValidation) {
      const snappedTime = snapToIncrement(target.time, timeIncrement);
      setSnapTime(snappedTime);

      const resolvedStaffId = target.staffId === "__date_column__"
        ? currentDrag.originalStaffId
        : target.staffId;
      const result = validatePlacement(currentDrag.appointment, {
        ...target,
        staffId: resolvedStaffId,
        time: snappedTime,
      });
      setValidationState(result);
    } else {
      setValidationState(null);
      setSnapTime(null);
    }
  }, [enableConflictValidation, validatePlacement, timeIncrement]);

  const endDrag = useCallback(() => {
    let confirmation: RescheduleConfirmation | null = null;

    const currentDrag = dragStateRef.current;
    const currentDrop = dropTargetRef.current;

    if (currentDrag && currentDrop) {
      const hasChanged =
        currentDrop.date !== currentDrag.originalDate ||
        currentDrop.time !== currentDrag.originalTime ||
        currentDrop.staffId !== currentDrag.originalStaffId;

      if (hasChanged) {
        const snappedTime = snapToIncrement(currentDrop.time, timeIncrement);
        // In week/3-day date columns the staffId is a sentinel; preserve original staff.
        const resolvedStaffId = currentDrop.staffId === "__date_column__"
          ? currentDrag.originalStaffId
          : currentDrop.staffId;
        const effectiveTarget: DropTarget = { ...currentDrop, staffId: resolvedStaffId, time: snappedTime };
        const validation = validatePlacement(currentDrag.appointment, effectiveTarget);

        if (!validation.valid) {
          setConflictError(validation.reason || t("web.provider.portal.dragDropCalendar.cannotPlace"));
          toast.error(validation.reason || t("web.provider.portal.dragDropCalendar.cannotPlaceConflicts"));
        } else {
          const newStaff = teamMembers.find((m) => m.id === effectiveTarget.staffId);
          confirmation = {
            appointment: currentDrag.appointment,
            newDate: effectiveTarget.date,
            newTime: snappedTime,
            newStaffId: effectiveTarget.staffId,
            newStaffName: newStaff?.name || currentDrag.appointment.team_member_name || t("web.provider.portal.dragDropCalendar.sameStaff"),
          };
        }
      }
    }

    if (confirmation) {
      setRescheduleConfirmation(confirmation);
    }

    dragStateRef.current = null;
    dropTargetRef.current = null;
    setIsDragging(false);
    setDragState(null);
    setDropTarget(null);
    setConflictError(null);
  }, [teamMembers, validatePlacement, timeIncrement, t]);

  const confirmReschedule = useCallback(async () => {
    if (!rescheduleConfirmation) return;

    setIsRescheduling(true);
    try {
      await onReschedule(
        rescheduleConfirmation.appointment.id,
        rescheduleConfirmation.newDate,
        rescheduleConfirmation.newTime,
        rescheduleConfirmation.newStaffId
      );
      setRescheduleConfirmation(null);
    } catch (error) {
      console.error("Failed to reschedule:", error);
      // §Provider-launch (audit 2026-04): the dialog previously only
      // logged failures, leaving the user staring at a spinner-free modal
      // with no indication that the reschedule was rejected. Surface the
      // server message (e.g. slot conflict / version conflict) via toast
      // and keep the dialog open so they can pick a different time.
      const message =
        error instanceof Error && error.message
          ? error.message
          : t("web.provider.portal.dragDropCalendar.rescheduleFailed");
      toast.error(message);
    } finally {
      setIsRescheduling(false);
    }
  }, [rescheduleConfirmation, onReschedule, t]);

  const cancelReschedule = useCallback(() => {
    setRescheduleConfirmation(null);
  }, []);

  // Keyboard navigation for moving appointments
  const moveWithKeyboard = useCallback((direction: "up" | "down" | "left" | "right") => {
    if (!focusedAppointmentId) return;
    
    const appointment = allAppointments.find(a => a.id === focusedAppointmentId);
    if (!appointment) return;
    
    const currentStaffIndex = teamMembers.findIndex(m => m.id === appointment.team_member_id);
    const currentMinutes = timeToMinutes(appointment.scheduled_time);
    
    let newTime = appointment.scheduled_time;
    let newStaffId = appointment.team_member_id;
    
    switch (direction) {
      case "up":
        // Move earlier by increment
        newTime = minutesToTime(Math.max(0, currentMinutes - timeIncrement));
        break;
      case "down":
        // Move later by increment
        newTime = minutesToTime(Math.min(24 * 60 - 1, currentMinutes + timeIncrement));
        break;
      case "left":
        // Move to previous staff member
        if (currentStaffIndex > 0) {
          newStaffId = teamMembers[currentStaffIndex - 1].id;
        }
        break;
      case "right":
        // Move to next staff member
        if (currentStaffIndex < teamMembers.length - 1) {
          newStaffId = teamMembers[currentStaffIndex + 1].id;
        }
        break;
    }
    
    // Check if we can move there
    if (enableConflictValidation) {
      const validation = validatePlacement(appointment, {
        date: appointment.scheduled_date,
        time: newTime,
        staffId: newStaffId,
      });
      
      if (!validation.valid) {
        toast.error(validation.reason || t("web.provider.portal.dragDropCalendar.cannotMove"));
        return;
      }
    }
    
    // If position changed, trigger reschedule
    if (newTime !== appointment.scheduled_time || newStaffId !== appointment.team_member_id) {
      onReschedule(
        appointment.id,
        appointment.scheduled_date,
        newTime,
        newStaffId
      ).then(() => {
        toast.success(t("web.provider.portal.dragDropCalendar.appointmentMoved"));
      }).catch((error) => {
        console.error("Failed to move appointment:", error);
        toast.error(t("web.provider.portal.dragDropCalendar.moveFailed"));
      });
    }
  }, [focusedAppointmentId, allAppointments, teamMembers, enableConflictValidation, onReschedule, timeIncrement, t]);

  // Handle keyboard events
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!focusedAppointmentId) return;
      
      // Arrow keys for moving
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const direction = e.key.replace("Arrow", "").toLowerCase() as "up" | "down" | "left" | "right";
        moveWithKeyboard(direction);
      }
      
      // Escape to clear focus
      if (e.key === "Escape") {
        setFocusedAppointmentId(null);
      }
    };
    
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focusedAppointmentId, moveWithKeyboard]);

  const parseTimeParts = (time?: string): { hour: number; minute: number } => {
    if (typeof time !== "string") return { hour: 0, minute: 0 };
    const [hourRaw, minuteRaw] = time.split(":").map(Number);
    return {
      hour: Number.isFinite(hourRaw) ? Math.max(0, Math.min(23, hourRaw)) : 0,
      minute: Number.isFinite(minuteRaw) ? Math.max(0, Math.min(59, minuteRaw)) : 0,
    };
  };

  const formatTime12h = (time: string) => {
    const { hour, minute } = parseTimeParts(time);
    return format(new Date(2000, 0, 1, hour, minute), "h:mm a");
  };

  const formatDate = (dateStr: string) => {
    return format(new Date(dateStr), "EEE, MMM d, yyyy");
  };

  const getEndTime = (startTime: string, durationMinutes: number) => {
    const { hour, minute } = parseTimeParts(startTime);
    const endDate = addMinutes(new Date(2000, 0, 1, hour, minute), durationMinutes);
    return format(endDate, "HH:mm");
  };

  return (
    <DragDropContext.Provider
      value={{
        isDragging,
        dragState,
        dropTarget,
        validationState,
        snapTime,
        startDrag,
        updateDropTarget,
        endDrag,
        confirmReschedule,
        cancelReschedule,
        moveWithKeyboard,
        focusedAppointmentId,
        setFocusedAppointmentId,
      }}
    >
      {children}

      {/* Reschedule Confirmation Dialog */}
      <Dialog open={!!rescheduleConfirmation} onOpenChange={() => cancelReschedule()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("web.provider.portal.dragDropCalendar.confirmTitle")}</DialogTitle>
            <DialogDescription>
              {t("web.provider.portal.dragDropCalendar.confirmDescription")}
            </DialogDescription>
          </DialogHeader>

          {rescheduleConfirmation && (
            <div className="space-y-4 py-4">
              {/* Client & Service Info */}
              <div className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
                  <User className="w-5 h-5 text-primary" />
                </div>
                <div>
                  <p className="font-semibold">
                    {rescheduleConfirmation.appointment.client_name}
                  </p>
                  <p className="text-sm text-gray-500">
                    {rescheduleConfirmation.appointment.service_name}
                  </p>
                </div>
              </div>

              {/* Change Summary */}
              <div className="space-y-3">
                {/* Date Change */}
                <div className="flex items-center gap-3">
                  <div className="flex-1">
                    <p className="text-xs text-gray-500 mb-1">{t("web.provider.portal.dragDropCalendar.from")}</p>
                    <p className="font-medium">
                      {formatDate(rescheduleConfirmation.appointment.scheduled_date)}
                    </p>
                    <p className="text-sm text-gray-600">
                      {formatTime12h(rescheduleConfirmation.appointment.scheduled_time)} -{" "}
                      {formatTime12h(
                        getEndTime(
                          rescheduleConfirmation.appointment.scheduled_time,
                          rescheduleConfirmation.appointment.duration_minutes
                        )
                      )}
                    </p>
                  </div>
                  <ArrowRight className="w-5 h-5 text-gray-400" />
                  <div className="flex-1 text-end">
                    <p className="text-xs text-gray-500 mb-1">{t("web.provider.portal.dragDropCalendar.to")}</p>
                    <p className="font-medium text-primary">
                      {formatDate(rescheduleConfirmation.newDate)}
                    </p>
                    <p className="text-sm text-primary">
                      {formatTime12h(rescheduleConfirmation.newTime)} -{" "}
                      {formatTime12h(
                        getEndTime(
                          rescheduleConfirmation.newTime,
                          rescheduleConfirmation.appointment.duration_minutes
                        )
                      )}
                    </p>
                  </div>
                </div>

                {/* Staff Change (if different) */}
                {rescheduleConfirmation.newStaffId !==
                  rescheduleConfirmation.appointment.team_member_id && (
                  <div className="flex items-center gap-3 p-3 bg-blue-50 rounded-lg">
                    <User className="w-5 h-5 text-blue-600" />
                    <div className="flex-1">
                      <p className="text-sm text-blue-600">
                        {t("web.provider.portal.dragDropCalendar.assignedTo", { name: rescheduleConfirmation.newStaffName })}
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {/* Warning */}
              <div className="flex items-start gap-2 p-3 bg-amber-50 rounded-lg border border-amber-200">
                <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <p className="text-sm text-amber-800">
                  {t("web.provider.portal.dragDropCalendar.clientNotified")}
                </p>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={cancelReschedule}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={confirmReschedule}
              disabled={isRescheduling}
              className="bg-primary hover:bg-primary-hover"
            >
              {isRescheduling ? t("web.provider.portal.dragDropCalendar.rescheduling") : t("web.provider.portal.dragDropCalendar.confirmReschedule")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DragDropContext.Provider>
  );
}

// Draggable appointment wrapper
interface DraggableAppointmentProps {
  appointment: Appointment;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Allow keyboard navigation */
  enableKeyboardNav?: boolean;
}

const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

function findDropTargetFromPoint(clientX: number, clientY: number): { date: string; time: string; staffId: string } | null {
  // Prefer elementsFromPoint: on touch devices the finger covers the slot, so the topmost
  // node is often the appointment/card — not the droppable wrapper.
  const list =
    typeof document.elementsFromPoint === "function"
      ? document.elementsFromPoint(clientX, clientY)
      : document.elementFromPoint(clientX, clientY)
        ? [document.elementFromPoint(clientX, clientY)!]
        : [];

  for (const el of list) {
    let current: Element | null = el;
    while (current) {
      const date = current.getAttribute("data-droppable-date");
      const time = current.getAttribute("data-droppable-time");
      const staffId = current.getAttribute("data-droppable-staff-id");
      if (date && time && staffId) return { date, time, staffId };
      current = current.parentElement;
    }
  }
  return null;
}

export function DraggableAppointment({
  appointment,
  children,
  className,
  style,
  enableKeyboardNav = true,
}: DraggableAppointmentProps) {
  const { 
    startDrag, 
    endDrag, 
    updateDropTarget,
    isDragging, 
    dragState,
    focusedAppointmentId,
    setFocusedAppointmentId,
  } = useDragDrop();
  const { t } = useTranslation();
  const isDraggingThis = isDragging && dragState?.appointment.id === appointment.id;
  const isFocused = focusedAppointmentId === appointment.id;

  const longPressTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchDragActiveRef = React.useRef(false);
  const touchStartPosRef = React.useRef<{ x: number; y: number } | null>(null);

  const clearLongPressTimer = React.useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleTouchStart = React.useCallback((e: React.TouchEvent) => {
    if (e.targetTouches.length !== 1) return;
    e.stopPropagation();
    const touch = e.targetTouches[0];
    touchStartPosRef.current = { x: touch.clientX, y: touch.clientY };
    clearLongPressTimer();
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      touchDragActiveRef.current = true;
      startDrag(appointment);
    }, LONG_PRESS_MS);
  }, [appointment, startDrag, clearLongPressTimer]);

  const handleTouchMove = React.useCallback((e: React.TouchEvent) => {
    if (e.targetTouches.length !== 1) return;
    if (touchDragActiveRef.current) {
      e.stopPropagation();
    }
    const touch = e.targetTouches[0];
    if (longPressTimerRef.current) {
      const start = touchStartPosRef.current;
      if (start && (Math.abs(touch.clientX - start.x) > LONG_PRESS_MOVE_TOLERANCE_PX || Math.abs(touch.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX)) {
        clearLongPressTimer();
      }
      return;
    }
    if (touchDragActiveRef.current) {
      e.preventDefault();
      const target = findDropTargetFromPoint(touch.clientX, touch.clientY);
      if (target) updateDropTarget(target);
      else updateDropTarget(null);
    }
  }, [updateDropTarget, clearLongPressTimer]);

  const handleTouchEnd = React.useCallback((e: React.TouchEvent) => {
    if (touchDragActiveRef.current) {
      e.stopPropagation();
    }
    clearLongPressTimer();
    if (touchDragActiveRef.current) {
      touchDragActiveRef.current = false;
      endDrag();
    }
    touchStartPosRef.current = null;
  }, [endDrag, clearLongPressTimer]);

  const handleTouchCancel = React.useCallback((e: React.TouchEvent) => {
    if (touchDragActiveRef.current) {
      e.stopPropagation();
    }
    clearLongPressTimer();
    if (touchDragActiveRef.current) {
      touchDragActiveRef.current = false;
      endDrag();
    }
    touchStartPosRef.current = null;
  }, [endDrag, clearLongPressTimer]);

  React.useEffect(() => () => clearLongPressTimer(), [clearLongPressTimer]);

  // When touch-dragging, prevent document scroll so the drag is stable
  React.useEffect(() => {
    if (!isDraggingThis) return;
    const preventScroll = (e: TouchEvent) => {
      if (touchDragActiveRef.current) e.preventDefault();
    };
    document.addEventListener("touchmove", preventScroll, { passive: false });
    return () => document.removeEventListener("touchmove", preventScroll);
  }, [isDraggingThis]);

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", appointment.id);
    startDrag(appointment);
  };

  const handleDragEnd = () => {
    endDrag();
  };

  const handleFocus = () => {
    if (enableKeyboardNav) {
      setFocusedAppointmentId(appointment.id);
    }
  };

  const handleBlur = () => {
    // Don't clear immediately - allow keyboard events to process
    setTimeout(() => {
      if (focusedAppointmentId === appointment.id) {
        // Only clear if this appointment is still focused
      }
    }, 100);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Enter to open details (parent component handles this)
    if (e.key === "Enter") {
      e.preventDefault();
      // Let the click handler in parent take care of opening details
    }
  };

  return (
    <div
      draggable
      tabIndex={enableKeyboardNav ? 0 : undefined}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      style={{ ...style, touchAction: "manipulation" }}
      className={cn(
        "cursor-grab active:cursor-grabbing",
        "focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1",
        "select-none",
        isDraggingThis && "opacity-50 pointer-events-none",
        isFocused && "ring-2 ring-primary ring-offset-1",
        className
      )}
      aria-label={t("web.provider.portal.dragDropCalendar.appointmentAria", {
        client: appointment.client_name,
        service: appointment.service_name,
        time: appointment.scheduled_time,
      })}
    >
      {children}
      
      {/* Keyboard navigation hint */}
      {isFocused && enableKeyboardNav && (
        <div className="absolute -bottom-6 left-0 right-0 text-[10px] text-center text-gray-400 whitespace-nowrap z-50 pointer-events-none">
          {t("web.provider.portal.dragDropCalendar.keyboardHint")}
        </div>
      )}
    </div>
  );
}

// Droppable time slot wrapper
interface DroppableTimeSlotProps {
  date: string;
  time: string;
  staffId: string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function DroppableTimeSlot({
  date,
  time,
  staffId,
  children,
  className,
  style,
}: DroppableTimeSlotProps) {
  const { isDragging, updateDropTarget, dropTarget, validationState, snapTime } = useDragDrop();
  const { t } = useTranslation();
  const [_isOver, setIsOver] = useState(false);

  const isCurrentDropTarget =
    dropTarget?.date === date &&
    dropTarget?.staffId === staffId &&
    (dropTarget?.time === time || snapTime === time);

  // Determine border color based on validation
  const getValidationColors = () => {
    if (!isCurrentDropTarget || !validationState) {
      return {
        ring: "ring-primary",
        bg: "bg-primary/10",
      };
    }
    
    if (validationState.valid) {
      return {
        ring: "ring-green-500",
        bg: "bg-green-100",
      };
    }
    
    return {
      ring: "ring-red-500",
      bg: "bg-red-100",
    };
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!isDragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (!isDragging) return;
    e.preventDefault();
    setIsOver(true);
    updateDropTarget({ date, time, staffId });
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!isDragging) return;
    e.preventDefault();
    setIsOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!isDragging) return;
    e.preventDefault();
    setIsOver(false);
    // The actual reschedule is handled by endDrag in the provider
  };

  const colors = getValidationColors();

  return (
    <div
      data-droppable-date={date}
      data-droppable-time={time}
      data-droppable-staff-id={staffId}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={style}
      className={cn(
        "transition-colors relative",
        isDragging && "bg-gray-50",
        isCurrentDropTarget && `${colors.bg} ring-2 ${colors.ring} ring-inset`,
        className
      )}
    >
      {children}
      
      {/* Validation indicator tooltip */}
      {isCurrentDropTarget && validationState && !validationState.valid && (
        <div className="absolute top-1 start-1 end-1 z-50 pointer-events-none">
          <div className="bg-red-600 text-white text-xs px-2 py-1 rounded shadow-lg flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" />
            <span className="truncate">{validationState.reason || t("web.provider.portal.dragDropCalendar.cannotPlaceHere")}</span>
          </div>
        </div>
      )}
      
      {/* Valid placement indicator */}
      {isCurrentDropTarget && validationState?.valid && (
        <div className="absolute top-1 end-1 z-50 pointer-events-none">
          <div className="bg-green-600 text-white p-1 rounded-full shadow-lg">
            <Check className="w-3 h-3" />
          </div>
        </div>
      )}
    </div>
  );
}

// Visual drag indicator showing where the appointment will be placed
interface DragIndicatorProps {
  time: string;
  duration: number;
  className?: string;
}

export function DragIndicator({ time, duration, className }: DragIndicatorProps) {
  const { t } = useTranslation();
  const parseTimeParts = (timeStr?: string): { hour: number; minute: number } => {
    if (typeof timeStr !== "string") return { hour: 0, minute: 0 };
    const [hourRaw, minuteRaw] = timeStr.split(":").map(Number);
    return {
      hour: Number.isFinite(hourRaw) ? Math.max(0, Math.min(23, hourRaw)) : 0,
      minute: Number.isFinite(minuteRaw) ? Math.max(0, Math.min(59, minuteRaw)) : 0,
    };
  };

  const formatTime12h = (timeStr: string) => {
    const { hour, minute } = parseTimeParts(timeStr);
    return format(new Date(2000, 0, 1, hour, minute), "h:mm a");
  };

  return (
    <div
      className={cn(
        "absolute inset-x-1 rounded-lg border-2 border-dashed border-primary",
        "bg-primary/10 flex items-center justify-center",
        "pointer-events-none z-50",
        className
      )}
    >
      <div className="text-center">
        <Clock className="w-4 h-4 text-primary mx-auto mb-1" />
        <p className="text-xs font-medium text-primary">
          {formatTime12h(time)}
        </p>
        <p className="text-[10px] text-primary/70">{t("web.provider.portal.dragDropCalendar.durationMin", { count: duration })}</p>
      </div>
    </div>
  );
}

/**
 * Ghost preview overlay during drag operation
 * Shows a semi-transparent preview of the appointment at the current drop position
 */
interface DragGhostOverlayProps {
  /** Height in pixels per hour */
  hourHeight?: number;
  /** Start hour of the calendar */
  startHour?: number;
}

export function DragGhostOverlay({ 
  hourHeight = 60, 
  startHour = 8 
}: DragGhostOverlayProps) {
  const { isDragging, dragState, dropTarget, validationState, snapTime } = useDragDrop();
  const { t } = useTranslation();

  if (!isDragging || !dragState || !dropTarget) {
    return null;
  }

  const appointment = dragState.appointment;
  const displayTime = snapTime || dropTarget.time;
  const parseTimeParts = (timeStr?: string): { hour: number; minute: number } => {
    if (typeof timeStr !== "string") return { hour: 0, minute: 0 };
    const [hourRaw, minuteRaw] = timeStr.split(":").map(Number);
    return {
      hour: Number.isFinite(hourRaw) ? Math.max(0, Math.min(23, hourRaw)) : 0,
      minute: Number.isFinite(minuteRaw) ? Math.max(0, Math.min(59, minuteRaw)) : 0,
    };
  };
  
  // Calculate position
  const { hour, minute: min } = parseTimeParts(displayTime);
  const top = ((hour - startHour) * hourHeight) + ((min / 60) * hourHeight);
  const height = Math.max((appointment.duration_minutes / 60) * hourHeight, 36);

  const formatTime12h = (timeStr: string) => {
    const { hour: h, minute: m } = parseTimeParts(timeStr);
    return format(new Date(2000, 0, 1, h, m), "h:mm a");
  };

  const isValid = validationState?.valid ?? true;

  return (
    <div
      className={cn(
        "absolute left-1 right-1 rounded-lg border-2 border-dashed",
        "flex flex-col p-2 pointer-events-none z-40",
        "transition-all duration-75 ease-out",
        isValid
          ? "border-green-500 bg-green-100/80"
          : "border-red-500 bg-red-100/80"
      )}
      style={{
        top: `${top}px`,
        height: `${height}px`,
        opacity: 0.9,
      }}
    >
      <div className="flex items-center justify-between">
        <span className={cn(
          "text-xs font-bold",
          isValid ? "text-green-700" : "text-red-700"
        )}>
          {appointment.client_name}
        </span>
        {isValid ? (
          <Check className="w-4 h-4 text-green-600" />
        ) : (
          <X className="w-4 h-4 text-red-600" />
        )}
      </div>
      <span className={cn(
        "text-[10px]",
        isValid ? "text-green-600" : "text-red-600"
      )}>
        {t("web.provider.portal.dragDropCalendar.timeDuration", {
          time: formatTime12h(displayTime),
          minutes: appointment.duration_minutes,
        })}
      </span>
      {!isValid && validationState?.reason && (
        <span className="text-[9px] text-red-600 mt-1 truncate">
          {validationState.reason}
        </span>
      )}
    </div>
  );
}

/**
 * Snap line indicator showing the time increment boundary
 */
interface SnapLineIndicatorProps {
  /** Height in pixels per hour */
  hourHeight?: number;
  /** Start hour of the calendar */
  startHour?: number;
}

export function SnapLineIndicator({
  hourHeight = 60,
  startHour = 8,
}: SnapLineIndicatorProps) {
  const { isDragging, snapTime } = useDragDrop();

  if (!isDragging || !snapTime) {
    return null;
  }

  const [hourRaw, minRaw] = snapTime.split(":").map(Number);
  const hour = Number.isFinite(hourRaw) ? Math.max(0, Math.min(23, hourRaw)) : 0;
  const min = Number.isFinite(minRaw) ? Math.max(0, Math.min(59, minRaw)) : 0;
  const top = ((hour - startHour) * hourHeight) + ((min / 60) * hourHeight);

  return (
    <div
      className="absolute left-0 right-0 h-0.5 bg-primary pointer-events-none z-30"
      style={{ top: `${top}px` }}
    >
      <div className="absolute -left-1 -top-1 w-2 h-2 rounded-full bg-primary" />
      <div className="absolute start-2 -top-3 text-[10px] font-medium text-primary bg-white px-1 rounded shadow">
        {snapTime}
      </div>
    </div>
  );
}

export { CalendarIconLegend } from "@/components/provider-portal/CalendarIconLegend";
