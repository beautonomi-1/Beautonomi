import AsyncStorage from "@react-native-async-storage/async-storage";

export type CheckoutExtras = {
  addonIds: string[];
  productLines: { product_id: string; product_variant_id?: string; quantity: number }[];
  promoCode?: string;
  promoPrefill?: boolean;
  giftCardCode?: string;
  houseCallInstructions?: string;
};

const PREFIX = "beautonomi_checkout_extras:";
const LEGACY_KEYS = [
  "beautonomi_booking_addons",
  "beautonomi_booking_promotion_code",
  "beautonomi_booking_promotion_prefill",
  "beautonomi_booking_gift_card_code",
  "beautonomi_booking_product_cart",
  "beautonomi_booking_house_call_instructions",
];

/** One checkout at a time: saving a new hold removes every older entry. */
export async function saveCheckoutExtras(holdId: string, extras: CheckoutExtras): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const old = keys.filter((k) => k.startsWith(PREFIX) && k !== PREFIX + holdId);
  await AsyncStorage.multiRemove([...old, ...LEGACY_KEYS]);
  await AsyncStorage.setItem(PREFIX + holdId, JSON.stringify(extras));
}

export async function loadCheckoutExtras(holdId: string): Promise<CheckoutExtras | null> {
  try {
    const raw = await AsyncStorage.getItem(PREFIX + holdId);
    return raw ? (JSON.parse(raw) as CheckoutExtras) : null;
  } catch {
    return null;
  }
}

export const clearCheckoutExtras = (holdId: string) => AsyncStorage.removeItem(PREFIX + holdId);