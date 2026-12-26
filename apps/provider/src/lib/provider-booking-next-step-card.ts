import type { Ionicons } from "@expo/vector-icons";

/** Minimal fields for next-step card copy (house-call stages must match DB). */
export type BookingNextStepCardInput = {
  status?: string | null;
  db_status?: string | null;
  current_stage?: string | null;
  arrival_otp_verified?: boolean | null;
  qr_code_verified?: boolean | null;
  needs_close_out?: boolean | null;
  suggested_close_out_action?: "complete" | "review" | "provider_cancel" | null;
  customer_running_late_at?: string | null;
  customer_running_late_minutes?: number | null;
  provider_late_ack_at?: string | null;
  deposit_due_at?: string | null;
};

function resolveBookingLifecycle(booking: BookingNextStepCardInput): string {
  const raw = (booking.db_status || booking.status || "").toLowerCase();
  if (raw === "booked") return "confirmed";
  if (raw === "started") return "in_progress";
  return raw;
}

type NextStepTranslate = (key: string, opts?: Record<string, unknown>) => string;

export function getBookingNextStepCard(
  booking: BookingNextStepCardInput,
  options: {
    outstanding: number;
    isAtHome: boolean;
    isAtSalon: boolean;
    needsCloseOut?: boolean;
    openProductCount?: number;
    depositCollectAmount?: number;
  },
  nt?: NextStepTranslate,
): { title: string; description: string; icon: keyof typeof Ionicons.glyphMap; color: string } {
  const status = resolveBookingLifecycle(booking);
  const depositDue =
    (options.depositCollectAmount ?? 0) > 0.01 &&
    status === "pending" &&
    Boolean(booking.deposit_due_at);
  if (depositDue) {
    if (nt) {
      return {
        title: nt("depositHold.title"),
        description: nt("depositHold.body"),
        icon: "card-outline",
        color: "#d97706",
      };
    }
    return {
      title: "Collect deposit",
      description:
        "The client must pay the deposit before this booking is confirmed. Collect it or send a payment link.",
      icon: "card-outline",
      color: "#d97706",
    };
  }
  const needsCloseOut = options.needsCloseOut === true || booking.needs_close_out === true;
  if (needsCloseOut) {
    const action = booking.suggested_close_out_action ?? "review";
    const closeOutKey =
      action === "complete" ? "complete" : action === "provider_cancel" ? "providerCancel" : "review";
    if (nt) {
      return {
        title: nt(`closeOut.${closeOutKey}.title`),
        description: nt(`closeOut.${closeOutKey}.body`),
        icon:
          action === "provider_cancel"
            ? "home-outline"
            : action === "complete"
              ? "checkmark-done-outline"
              : "alert-circle-outline",
        color: action === "provider_cancel" ? "#dc2626" : "#d97706",
      };
    }
    if (action === "complete") {
      return {
        title: "Close out appointment",
        description: "Service should be finished. Mark completed and settle any remaining balance.",
        icon: "checkmark-done-outline",
        color: "#d97706",
      };
    }
    if (action === "provider_cancel") {
      return {
        title: "Close out house call",
        description: "The visit window has passed. Review the booking and cancel or mark no-show if the client did not arrive.",
        icon: "home-outline",
        color: "#dc2626",
      };
    }
    return {
      title: "Needs close-out",
      description: "The appointment window has ended. Complete, reschedule, or mark no-show so reports stay accurate.",
      icon: "alert-circle-outline",
      color: "#d97706",
    };
  }
  if (booking.customer_running_late_at && !booking.provider_late_ack_at) {
    const mins = booking.customer_running_late_minutes;
    return {
      title: "Customer running late",
      description:
        typeof mins === "number" && mins > 0
          ? `They reported about ${mins} min late. Acknowledge so they know you're expecting them.`
          : "They reported running late. Acknowledge so they know you're expecting them.",
      icon: "time-outline",
      color: "#b45309",
    };
  }
  if (status === "pending" || status === "pending_payment") {
    return {
      title: "Review and confirm",
      description: "Confirm the appointment, collect any required payment, or reschedule before the visit.",
      icon: "alert-circle-outline",
      color: "#d97706",
    };
  }
  if (options.isAtHome && booking.current_stage === "provider_on_way") {
    return {
      title: "Mark arrival next",
      description: "You are en route. Mark arrived when you reach the client, then verify their PIN or QR.",
      icon: "navigate-outline",
      color: "#7c3aed",
    };
  }
  if (
    options.isAtHome &&
    booking.current_stage === "provider_arrived" &&
    !booking.arrival_otp_verified &&
    !booking.qr_code_verified
  ) {
    return {
      title: "Verify arrival",
      description: "Ask the client for their arrival PIN or QR before starting the service.",
      icon: "qr-code-outline",
      color: "#7c3aed",
    };
  }
  if (
    options.isAtHome &&
    booking.current_stage === "provider_arrived" &&
    (booking.arrival_otp_verified || booking.qr_code_verified) &&
    (status === "confirmed" || status === "booked")
  ) {
    return {
      title: "Ready for service",
      description: "Client arrival confirmed. Start the service from the Journey card.",
      icon: "play-circle-outline",
      color: "#2563eb",
    };
  }
  if (status === "waiting") {
    if (options.isAtHome) {
      return {
        title: "House call in salon status",
        description: "Reset to confirmed in Booking actions to restart the journey.",
        icon: "home-outline",
        color: "#dc2626",
      };
    }
    return {
      title: "Client is waiting",
      description: "The client has arrived and is in the waiting area. Check them in when you are ready.",
      icon: "time-outline",
      color: "#d97706",
    };
  }
  if (status === "checked_in") {
    if (options.isAtHome) {
      return {
        title: "House call in salon status",
        description: "Reset to confirmed in Booking actions to restart the journey.",
        icon: "home-outline",
        color: "#dc2626",
      };
    }
    return {
      title: "Client checked in",
      description: "Client is at your station. Start the service when ready.",
      icon: "person-circle-outline",
      color: "#2563eb",
    };
  }
  if (
    (status === "confirmed" || status === "booked") &&
    options.isAtHome &&
    (options.depositCollectAmount ?? 0) > 0.01
  ) {
    if (nt) {
      return {
        title: nt("depositHold.beforeJourneyTitle"),
        description: nt("depositHold.beforeJourneyBody"),
        icon: "card-outline",
        color: "#d97706",
      };
    }
    return {
      title: "Deposit still due",
      description: "Collect the outstanding deposit before you start the journey.",
      icon: "card-outline",
      color: "#d97706",
    };
  }
  if (status === "confirmed" || status === "booked") {
    return {
      title: options.isAtHome ? "Ready for journey" : options.isAtSalon ? "Ready for check-in" : "Ready for service",
      description: options.isAtHome
        ? "Start journey when you leave for the client."
        : "Use the guided booking actions to check in the client or start service.",
      icon: options.isAtHome ? "car-outline" : "play-circle-outline",
      color: "#2563eb",
    };
  }
  if (status === "started" || status === "in_progress") {
    if (options.outstanding > 0) {
      return {
        title: "Service in progress",
        description: "Complete the service when finished, then settle any outstanding balance.",
        icon: "timer-outline",
        color: "#d97706",
      };
    }
    const openDuringService = options.openProductCount ?? 0;
    if (openDuringService > 0) {
      if (nt) {
        return {
          title: nt("products.handOver.title"),
          description: nt("products.handOver.body", { count: openDuringService }),
          icon: "cube-outline",
          color: "#d97706",
        };
      }
      return {
        title: "Hand over products",
        description:
          openDuringService === 1
            ? "Mark the product collected or finish delivery before completing the visit."
            : `${openDuringService} product orders still need pickup or delivery.`,
        icon: "cube-outline",
        color: "#d97706",
      };
    }
    return {
      title: "Service in progress",
      description: "Complete the service when finished, then settle any outstanding balance.",
      icon: "timer-outline",
      color: "#d97706",
    };
  }
  if (status === "completed" && options.outstanding > 0) {
    return {
      title: "Payment still due",
      description: "Send a payment link, take a card machine payment, or mark the remaining amount as paid.",
      icon: "card-outline",
      color: "#d97706",
    };
  }
  const openProducts = options.openProductCount ?? 0;
  if (status === "completed" && openProducts > 0) {
    if (nt) {
      return {
        title: nt("products.handOver.title"),
        description: nt("products.handOver.body", { count: openProducts }),
        icon: "cube-outline",
        color: "#d97706",
      };
    }
    return {
      title: "Hand over products",
      description:
        openProducts === 1
          ? "One product order still needs pickup or delivery."
          : `${openProducts} product orders still need pickup or delivery.`,
      icon: "cube-outline",
      color: "#d97706",
    };
  }
  if (status === "completed") {
    return {
      title: "Completed",
      description: "Receipt, payment, products, forms, and history remain available below.",
      icon: "checkmark-circle-outline",
      color: "#16a34a",
    };
  }
  if (status === "cancelled" || status === "no_show") {
    return {
      title: status === "no_show" ? "Marked no-show" : "Cancelled",
      description: "You can still review history, notify the customer, or handle refunds if payment exists.",
      icon: "close-circle-outline",
      color: "#dc2626",
    };
  }
  return {
    title: "Manage booking",
    description: "Review appointment details and use the available actions for this booking.",
    icon: "calendar-outline",
    color: "#4b5563",
  };
}
