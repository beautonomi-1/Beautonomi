export interface UserProperties {
  user_id: string;
  role: string;
  provider_id?: string;
  location_id?: string;
  is_verified?: boolean;
  plan_tier?: string;
  country?: string;
  city?: string;
  device_type?: string;
  platform?: string;
  portal?: string;
  app_version?: string;
  app_build?: string;
  os_version?: string;
  device_model?: string;
  /** First-touch acquisition params (from localStorage), for marketing cohorts */
  first_touch_utm_source?: string;
  first_touch_utm_medium?: string;
  first_touch_utm_campaign?: string;
  first_touch_utm_term?: string;
  first_touch_utm_content?: string;
  first_touch_gclid?: string;
  first_touch_fbclid?: string;
  first_touch_msclkid?: string;
  /** Resolved from Host → tenant_domains on identify request (§14.7). */
  active_tenant_id?: string;
  active_tenant_slug?: string;
  /** User preferred home market from `users.preferred_home_tenant_id`. */
  preferred_home_tenant_id?: string | null;
  preferred_language?: string | null;
  signup_source?: string | null;
  has_email?: boolean;
  has_phone?: boolean;
  has_name?: boolean;
  analytics_consent?: boolean;
  // Customer properties
  lifetime_bookings?: number;
  last_booking_date?: string;
  favorite_categories?: string[];
  loyalty_points?: number;
  membership_plan_id?: string;
  // Provider properties
  provider_status?: string;
  business_type?: string;
  locations_count?: number;
  staff_count?: number;
  yoco_enabled?: boolean;
  paystack_subaccount_status?: string;
  subscription_tier?: string;
  total_bookings?: number;
  total_revenue?: number;
}
