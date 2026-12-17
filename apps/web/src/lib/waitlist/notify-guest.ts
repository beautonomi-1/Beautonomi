import { enqueueNotification } from "@/lib/notifications/enqueue";
import { getNotificationTemplate } from "@/lib/notifications/onesignal";

const FALLBACK_SUBJECT = "Booking Slot Available - {{provider_name}}";
const FALLBACK_BODY =
  "A booking slot with {{provider_name}} has become available! Date: {{available_date}}, Time: {{available_time}}. Book now before it's gone!";
const FALLBACK_EMAIL =
  "<h2>Booking Slot Available</h2><p>Great news! A booking slot has become available.</p><p><strong>Provider:</strong> {{provider_name}}</p><p><strong>Date:</strong> {{available_date}}</p><p><strong>Time:</strong> {{available_time}}</p><p><strong>Services Available:</strong> {{services}}</p><p>This slot is in high demand. Book now to secure your appointment!</p>";
const FALLBACK_SMS =
  "Slot available! {{provider_name}} on {{available_date}} at {{available_time}}. Book now!";

export function fillWaitlistTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => variables[key] ?? "");
}

const CONFIRMED_SUBJECT = "Booking Confirmed - {{provider_name}}";
const CONFIRMED_BODY =
  "Your booking with {{provider_name}} on {{booking_date}} at {{booking_time}} has been confirmed!";
const CONFIRMED_EMAIL =
  "<h2>Booking Confirmed</h2><p>Your booking has been confirmed!</p><p><strong>Provider:</strong> {{provider_name}}</p><p><strong>Date:</strong> {{booking_date}}</p><p><strong>Time:</strong> {{booking_time}}</p><p><strong>Services:</strong> {{services}}</p><p><strong>Total:</strong> {{total_amount}}</p><p>Booking Number: {{booking_number}}</p>";
const CONFIRMED_SMS =
  "Booking confirmed! {{provider_name}} on {{booking_date}} at {{booking_time}}. Total: {{total_amount}}. Booking #{{booking_number}}";

/** Queue an email and SMS to an address that is not a customer account. */
export async function queueGuestTemplateNotice(input: {
  templateKey: string;
  dedupeKey: string;
  email: string | null;
  phone: string | null;
  variables: Record<string, string>;
  tenantId?: string | null;
  fallback: { subject: string; body: string; email: string; sms: string };
}): Promise<boolean> {
  const email = input.email?.trim() ?? "";
  const phone = input.phone?.trim() ?? "";
  if (!email.includes("@") && !phone) return false;

  const template = await getNotificationTemplate(input.templateKey);
  const variables = input.variables;
  const subject = fillWaitlistTemplate(String(template?.email_subject || input.fallback.subject), variables);
  const html = fillWaitlistTemplate(String(template?.email_body || input.fallback.email), variables);
  const text = fillWaitlistTemplate(String(template?.body || input.fallback.body), variables);
  const sms = fillWaitlistTemplate(String(template?.sms_body || input.fallback.sms), variables);

  let queued = false;
  if (email.includes("@")) {
    const result = await enqueueNotification({
      channel: "email",
      templateKey: input.templateKey,
      payload: { to: email, subject, html, body: text },
      dedupeKey: `${input.dedupeKey}:email`,
      tenantId: input.tenantId ?? null,
    });
    if (!result.error) queued = true;
  }
  if (phone) {
    const result = await enqueueNotification({
      channel: "sms",
      templateKey: input.templateKey,
      payload: { to: phone, body: sms },
      dedupeKey: `${input.dedupeKey}:sms`,
      tenantId: input.tenantId ?? null,
    });
    if (!result.error) queued = true;
  }
  return queued;
}

/** Queue the slot notice to a walk-in who has no customer account. */
export async function queueWaitlistGuestNotice(input: {
  entryId: string;
  email: string | null;
  phone: string | null;
  variables: Record<string, string>;
  tenantId?: string | null;
}): Promise<boolean> {
  return queueGuestTemplateNotice({
    templateKey: "booking_waitlist_available",
    dedupeKey: `waitlist:${input.entryId}:guest`,
    email: input.email,
    phone: input.phone,
    variables: input.variables,
    tenantId: input.tenantId,
    fallback: {
      subject: FALLBACK_SUBJECT,
      body: FALLBACK_BODY,
      email: FALLBACK_EMAIL,
      sms: FALLBACK_SMS,
    },
  });
}

/** Queue the confirmation to a walk-in who has no customer account. */
export async function queueGuestBookingConfirmation(input: {
  bookingId: string;
  email: string | null;
  phone: string | null;
  variables: Record<string, string>;
  tenantId?: string | null;
}): Promise<boolean> {
  return queueGuestTemplateNotice({
    templateKey: "booking_confirmed",
    dedupeKey: `booking:${input.bookingId}:guest`,
    email: input.email,
    phone: input.phone,
    variables: input.variables,
    tenantId: input.tenantId,
    fallback: {
      subject: CONFIRMED_SUBJECT,
      body: CONFIRMED_BODY,
      email: CONFIRMED_EMAIL,
      sms: CONFIRMED_SMS,
    },
  });
}
