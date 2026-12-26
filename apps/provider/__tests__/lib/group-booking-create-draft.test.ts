import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  clearGroupBookingCreateDraft,
  loadGroupBookingCreateDraft,
  saveGroupBookingCreateDraft,
} from "@/lib/group-booking-create-draft";

describe("group-booking-create-draft", () => {
  beforeEach(() => {
    AsyncStorage.clear();
  });

  it("saves and loads a draft", async () => {
    await saveGroupBookingCreateDraft("user-1", "prov-1", {
      clientRequestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      createForm: { title: "Test" },
      createParticipants: [],
      createProducts: [],
      createStep: "form",
      createPaymentMethod: "pay_later",
      createSendNotification: true,
    });
    const loaded = await loadGroupBookingCreateDraft("user-1", "prov-1");
    expect(loaded?.createForm).toEqual({ title: "Test" });
    await clearGroupBookingCreateDraft("user-1", "prov-1");
    expect(await loadGroupBookingCreateDraft("user-1", "prov-1")).toBeNull();
  });

  it("expires drafts older than 24 hours", async () => {
    await saveGroupBookingCreateDraft("user-1", "prov-1", {
      clientRequestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      createForm: { title: "Old" },
      createParticipants: [],
      createProducts: [],
      createStep: "form",
      createPaymentMethod: "pay_later",
      createSendNotification: true,
    });
    const key = "provider:group-booking-create-draft:user-1:prov-1";
    const raw = await AsyncStorage.getItem(key);
    const parsed = JSON.parse(raw ?? "{}");
    parsed.savedAt = Date.now() - 25 * 60 * 60 * 1000;
    await AsyncStorage.setItem(key, JSON.stringify(parsed));
    expect(await loadGroupBookingCreateDraft("user-1", "prov-1")).toBeNull();
  });
});