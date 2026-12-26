export type UnpaidCheckoutResume = {
  booking_id: string;
  booking_number: string | null;
  currency: string;
  services: Array<{
    offering_id: string;
    title: string;
    staff_id: string | null;
    staff_name: string | null;
    guest_name: string | null;
    duration_minutes: number;
    price: number;
  }>;
  addons: Array<{ id: string; title: string; quantity: number; price: number; duration_minutes: number }>;
  products: Array<{
    product_id: string;
    product_variant_id: string | null;
    name: string;
    quantity: number;
    unit_price: number;
    total_price: number;
  }>;
  group: {
    payment_mode: "organizer_pays_all" | "split";
    participants: Array<{
      name: string;
      email: string | null;
      phone: string | null;
      notes: string | null;
      service_id: string | null;
      service_name: string | null;
      is_primary: boolean;
    }>;
  } | null;
  special_requests: string | null;
  house_call_instructions: string | null;
  payment_option: "deposit" | "full";
  totals: {
    travel_fee: number;
    service_fee: number;
    tax: number;
    tax_inclusive: boolean;
    tip: number;
    discount: number;
    total: number;
    wallet_applied: number;
    gift_card_applied: number;
    reschedule_credit_applied: number;
    amount_due_now: number;
    remaining_later: number;
  };
};