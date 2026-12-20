import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

const CALENDAR_EVENT_STORAGE_KEY = (bookingId: string) => `beautonomi_cal_event_${bookingId}`;

type LegacyCalendar = {
  requestCalendarPermissionsAsync: () => Promise<{ status: string }>;
  getDefaultCalendarAsync: () => Promise<{ id: string; allowsModifications?: boolean } | null>;
  getCalendarsAsync: (entityType: string) => Promise<Array<{ id: string; allowsModifications?: boolean }>>;
  createEventAsync: (
    calendarId: string,
    details: Record<string, unknown>,
  ) => Promise<string>;
  updateEventAsync: (id: string, details: Record<string, unknown>) => Promise<string>;
  deleteEventAsync?: (id: string) => Promise<void>;
  EntityTypes: { EVENT: string };
};

async function loadCalendarModule(): Promise<LegacyCalendar> {
  try {
    const mod = await import("expo-calendar/legacy");
    return mod as unknown as LegacyCalendar;
  } catch {
    const mod = await import("expo-calendar");
    return mod as unknown as LegacyCalendar;
  }
}

export type SaveBookingCalendarParams = {
  bookingId: string;
  title: string;
  description: string;
  location: string;
  start: Date;
  end: Date;
  timeZone: string;
};

export class DeviceCalendarUserError extends Error {
  readonly openSettings: boolean;
  constructor(message: string, openSettings = false) {
    super(message);
    this.name = "DeviceCalendarUserError";
    this.openSettings = openSettings;
  }
}

async function resolveWritableCalendarId(Calendar: LegacyCalendar): Promise<string> {
  const defaultCal = await Calendar.getDefaultCalendarAsync();
  if (defaultCal?.id && defaultCal.allowsModifications !== false) {
    return defaultCal.id;
  }
  const calendars = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT);
  const writable = calendars.find((c) => c.allowsModifications);
  if (!writable?.id) {
    throw new DeviceCalendarUserError("No writable calendar found on this device.");
  }
  return writable.id;
}

export async function saveBookingToDeviceCalendar(params: SaveBookingCalendarParams): Promise<void> {
  if (Platform.OS === "web") {
    throw new DeviceCalendarUserError("Calendar save is not available in the browser.");
  }
  const Calendar = await loadCalendarModule();
  const { status } = await Calendar.requestCalendarPermissionsAsync();
  if (status !== "granted") {
    throw new DeviceCalendarUserError(
      "Calendar access was denied. You can still add the appointment with Google Calendar.",
      true,
    );
  }

  const calendarId = await resolveWritableCalendarId(Calendar);

  const payload = {
    title: params.title,
    startDate: params.start,
    endDate: params.end,
    location: params.location,
    notes: params.description,
    timeZone: params.timeZone,
    alarms: [{ relativeOffset: -60, method: "ALERT" as const }],
    availability: "BUSY" as const,
  };

  const storedId = await AsyncStorage.getItem(CALENDAR_EVENT_STORAGE_KEY(params.bookingId));
  if (storedId) {
    try {
      await Calendar.updateEventAsync(storedId, payload);
      return;
    } catch {
      await AsyncStorage.removeItem(CALENDAR_EVENT_STORAGE_KEY(params.bookingId));
    }
  }

  const eventId = await Calendar.createEventAsync(calendarId, payload);
  await AsyncStorage.setItem(CALENDAR_EVENT_STORAGE_KEY(params.bookingId), eventId);
}

export async function removeBookingFromDeviceCalendar(bookingId: string): Promise<boolean> {
  if (Platform.OS === "web") return false;
  const storedId = await AsyncStorage.getItem(CALENDAR_EVENT_STORAGE_KEY(bookingId));
  if (!storedId) return false;
  const Calendar = await loadCalendarModule();
  if (typeof Calendar.deleteEventAsync === "function") {
    await Calendar.deleteEventAsync(storedId);
  }
  await AsyncStorage.removeItem(CALENDAR_EVENT_STORAGE_KEY(bookingId));
  return true;
}

export async function hasStoredDeviceCalendarEvent(bookingId: string): Promise<boolean> {
  const storedId = await AsyncStorage.getItem(CALENDAR_EVENT_STORAGE_KEY(bookingId));
  return Boolean(storedId);
}
