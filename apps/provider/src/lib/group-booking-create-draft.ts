import AsyncStorage from "@react-native-async-storage/async-storage";

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PREFIX = "provider:group-booking-create-draft:";

export type GroupBookingCreateDraft = {
  savedAt: number;
  clientRequestId: string;
  createForm: Record<string, unknown>;
  createParticipants: unknown[];
  createProducts: unknown[];
  createStep: "form" | "review";
  createPaymentMethod: string;
  createSendNotification: boolean;
};

function storageKey(userId: string, providerId: string): string {
  return `${KEY_PREFIX}${userId}:${providerId}`;
}

export async function loadGroupBookingCreateDraft(
  userId: string,
  providerId: string,
): Promise<GroupBookingCreateDraft | null> {
  try {
    const raw = await AsyncStorage.getItem(storageKey(userId, providerId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GroupBookingCreateDraft;
    if (!parsed?.savedAt || Date.now() - parsed.savedAt > DRAFT_TTL_MS) {
      await AsyncStorage.removeItem(storageKey(userId, providerId));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function saveGroupBookingCreateDraft(
  userId: string,
  providerId: string,
  draft: Omit<GroupBookingCreateDraft, "savedAt">,
): Promise<void> {
  const payload: GroupBookingCreateDraft = { ...draft, savedAt: Date.now() };
  await AsyncStorage.setItem(storageKey(userId, providerId), JSON.stringify(payload));
}

export async function clearGroupBookingCreateDraft(
  userId: string,
  providerId: string,
): Promise<void> {
  await AsyncStorage.removeItem(storageKey(userId, providerId));
}

export async function clearAllGroupBookingCreateDraftsForUser(userId: string): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const prefix = `${KEY_PREFIX}${userId}:`;
  const toRemove = keys.filter((k) => k.startsWith(prefix));
  if (toRemove.length > 0) await AsyncStorage.multiRemove(toRemove);
}