const mockCreateEventAsync = jest.fn(async () => "evt-1");
const mockUpdateEventAsync = jest.fn(async () => "evt-1");
const mockDeleteEventAsync = jest.fn(async () => undefined);
const mockRequestCalendarPermissionsAsync = jest.fn(async () => ({ status: "granted" }));
const mockGetDefaultCalendarAsync = jest.fn(async () => ({ id: "cal-1", allowsModifications: true }));
const mockGetCalendarsAsync = jest.fn(async () => [{ id: "cal-1", allowsModifications: true }]);

jest.mock("expo-calendar/legacy", () => ({
  requestCalendarPermissionsAsync: (...args: unknown[]) => mockRequestCalendarPermissionsAsync(...args),
  getDefaultCalendarAsync: (...args: unknown[]) => mockGetDefaultCalendarAsync(...args),
  getCalendarsAsync: (...args: unknown[]) => mockGetCalendarsAsync(...args),
  createEventAsync: (...args: unknown[]) => mockCreateEventAsync(...args),
  updateEventAsync: (...args: unknown[]) => mockUpdateEventAsync(...args),
  deleteEventAsync: (...args: unknown[]) => mockDeleteEventAsync(...args),
  EntityTypes: { EVENT: "event" },
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  DeviceCalendarUserError,
  removeBookingFromDeviceCalendar,
  saveBookingToDeviceCalendar,
} from "@/lib/device-calendar";

describe("device calendar adapter", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("creates then updates the same stored event for a booking", async () => {
    const params = {
      bookingId: "b1",
      title: "Cut",
      description: "Booking",
      location: "Salon",
      start: new Date("2026-12-19T08:00:00.000Z"),
      end: new Date("2026-12-19T09:00:00.000Z"),
      timeZone: "Africa/Johannesburg",
    };
    await saveBookingToDeviceCalendar(params);
    expect(mockCreateEventAsync).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem("beautonomi_cal_event_b1")).toBe("evt-1");

    await saveBookingToDeviceCalendar(params);
    expect(mockUpdateEventAsync).toHaveBeenCalledWith("evt-1", expect.objectContaining({ title: "Cut" }));
    expect(mockCreateEventAsync).toHaveBeenCalledTimes(1);
  });

  it("asks the user to recover from denied permission", async () => {
    mockRequestCalendarPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    await expect(
      saveBookingToDeviceCalendar({
        bookingId: "b2",
        title: "Cut",
        description: "Booking",
        location: "Salon",
        start: new Date("2026-12-19T08:00:00.000Z"),
        end: new Date("2026-12-19T09:00:00.000Z"),
        timeZone: "Africa/Johannesburg",
      }),
    ).rejects.toBeInstanceOf(DeviceCalendarUserError);
  });

  it("removes a stored event", async () => {
    await AsyncStorage.setItem("beautonomi_cal_event_b3", "evt-3");
    await expect(removeBookingFromDeviceCalendar("b3")).resolves.toBe(true);
    expect(mockDeleteEventAsync).toHaveBeenCalledWith("evt-3");
  });
});
