-- Production checkout, booking completion, and the provider calendar failed
-- together after 10300/10189 revoked SELECT on providers.user_id and
-- provider_staff.user_id. Policies that still compared those columns were
-- evaluated as the signed-in role, so Postgres rejected the whole statement
-- ("permission denied for table providers/provider_staff") even when another
-- policy would have allowed the row.
--
-- Confirmed on production for Bantu (SUMMER20):
--   anon promotions read  -> 42501 provider_staff, shown as "Invalid or expired promo code"
--   anon offerings read   -> 42501 providers, shown as "We couldn't validate the selected services"
-- The provider time-block policies use the same comparisons. The same shape
-- (qualified or "FROM providers/provider_staff WHERE user_id = auth.uid()")
-- is rewritten everywhere it is still the live policy.
--
-- Policies that a later migration dropped are not recreated. In particular
-- booking_refunds writes stay service-role-only (10138) and the broad payroll
-- reads stay replaced by 10173.
--
-- These helpers read the private columns as the function owner and return
-- only a boolean. Callers still cannot select the columns.

CREATE OR REPLACE FUNCTION public.auth_user_owns_provider(p_provider_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p_provider_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.providers p
       WHERE p.id = p_provider_id
         AND p.user_id = auth.uid()
     );
$$;

CREATE OR REPLACE FUNCTION public.auth_user_is_staff_row(p_staff_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p_staff_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.provider_staff ps
       WHERE ps.id = p_staff_id
         AND ps.user_id = auth.uid()
     );
$$;

REVOKE ALL ON FUNCTION public.auth_user_owns_provider(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_user_is_staff_row(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_user_owns_provider(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.auth_user_is_staff_row(uuid) TO anon, authenticated, service_role;

DROP POLICY IF EXISTS "Providers can manage own category associations" ON public.provider_global_category_associations;
CREATE POLICY "Providers can manage own category associations" ON public.provider_global_category_associations
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_global_category_associations.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own categories" ON public.provider_categories;
CREATE POLICY "Providers can manage own categories" ON public.provider_categories
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_categories.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage links for own services" ON public.service_category_links;
CREATE POLICY "Providers can manage links for own services" ON public.service_category_links
FOR ALL
    USING (
        (service_type = 'offering' AND EXISTS (
            SELECT 1 FROM offerings
            WHERE offerings.id = service_category_links.service_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = offerings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )) OR
        (service_type = 'master_service' AND EXISTS (
            SELECT 1 FROM users
            WHERE users.id = auth.uid()
            AND users.role = 'superadmin'
        ))
    );

DROP POLICY IF EXISTS "Providers can manage own offerings" ON public.offerings;
CREATE POLICY "Providers can manage own offerings" ON public.offerings
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = offerings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own packages" ON public.service_packages;
CREATE POLICY "Providers can manage own packages" ON public.service_packages
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = service_packages.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own package items" ON public.service_package_items;
CREATE POLICY "Providers can manage own package items" ON public.service_package_items
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM service_packages
            WHERE service_packages.id = service_package_items.package_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = service_packages.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

-- service_addons is a view on staging and production. Policies apply to tables only.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'service_addons'
      AND c.relkind = 'r'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS "Providers can manage own addons" ON public.service_addons';
    EXECUTE $pol$
      CREATE POLICY "Providers can manage own addons" ON public.service_addons
      FOR ALL
      USING (
        EXISTS (
          SELECT 1 FROM providers
          WHERE providers.id = service_addons.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
      )
    $pol$;
  END IF;
END $$;

DROP POLICY IF EXISTS "Users can view booking services for accessible bookings" ON public.booking_services;
CREATE POLICY "Users can view booking services for accessible bookings" ON public.booking_services
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_services.booking_id
            AND (
                bookings.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                ) OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can view booking addons for accessible bookings" ON public.booking_addons;
CREATE POLICY "Users can view booking addons for accessible bookings" ON public.booking_addons
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_addons.booking_id
            AND (
                bookings.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND public.auth_user_owns_provider(providers.id)
                ) OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can view booking events for accessible bookings" ON public.booking_events;
CREATE POLICY "Users can view booking events for accessible bookings" ON public.booking_events
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_events.booking_id
            AND (
                bookings.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND public.auth_user_owns_provider(providers.id)
                ) OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can create booking events for accessible bookings" ON public.booking_events;
CREATE POLICY "Users can create booking events for accessible bookings" ON public.booking_events
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_events.booking_id
            AND (
                bookings.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND public.auth_user_owns_provider(providers.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can view additional charges for accessible bookings" ON public.additional_charges;
CREATE POLICY "Users can view additional charges for accessible bookings" ON public.additional_charges
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = additional_charges.booking_id
            AND (
                bookings.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND public.auth_user_owns_provider(providers.id)
                ) OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can create additional charges for own bookings" ON public.additional_charges;
CREATE POLICY "Providers can create additional charges for own bookings" ON public.additional_charges
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = additional_charges.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own availability blocks" ON public.availability_blocks;
CREATE POLICY "Providers can manage own availability blocks" ON public.availability_blocks
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = availability_blocks.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view payments for own bookings" ON public.payments;
CREATE POLICY "Providers can view payments for own bookings" ON public.payments
FOR SELECT
    USING (
        booking_id IS NOT NULL AND
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = payments.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view own payouts" ON public.payouts;
CREATE POLICY "Providers can view own payouts" ON public.payouts
FOR SELECT USING (
        auth.uid() IS NOT NULL AND EXISTS (
          SELECT 1 FROM providers p
          WHERE p.id = payouts.provider_id
          AND (public.auth_user_owns_provider(p.id) OR EXISTS (
            SELECT 1 FROM provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          ))
        )
      );

DROP POLICY IF EXISTS "Users can view own conversations" ON public.conversations;
CREATE POLICY "Users can view own conversations" ON public.conversations
FOR SELECT
    USING (
        customer_id = auth.uid() OR
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = conversations.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                 EXISTS (
                     SELECT 1 FROM provider_staff
                     WHERE provider_staff.provider_id = providers.id
                     AND public.auth_user_is_staff_row(provider_staff.id)
                 ))
        )
    );

DROP POLICY IF EXISTS "Users can create conversations" ON public.conversations;
CREATE POLICY "Users can create conversations" ON public.conversations
FOR INSERT
    WITH CHECK (
        customer_id = auth.uid() OR
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = conversations.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Users can update own conversations" ON public.conversations;
CREATE POLICY "Users can update own conversations" ON public.conversations
FOR UPDATE
    USING (
        customer_id = auth.uid() OR
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = conversations.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Users can view messages in accessible conversations" ON public.messages;
CREATE POLICY "Users can view messages in accessible conversations" ON public.messages
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM conversations
            WHERE conversations.id = messages.conversation_id
            AND (
                conversations.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = conversations.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can create messages in accessible conversations" ON public.messages;
CREATE POLICY "Users can create messages in accessible conversations" ON public.messages
FOR INSERT
    WITH CHECK (
        sender_id = auth.uid() AND
        EXISTS (
            SELECT 1 FROM conversations
            WHERE conversations.id = messages.conversation_id
            AND (
                conversations.customer_id = auth.uid() OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = conversations.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own message templates" ON public.message_templates;
CREATE POLICY "Providers can manage own message templates" ON public.message_templates
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = message_templates.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can respond to own reviews" ON public.reviews;
CREATE POLICY "Providers can respond to own reviews" ON public.reviews
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = reviews.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    )
    WITH CHECK (
        provider_response IS NOT NULL OR
        provider_response_at IS NOT NULL
    );

DROP POLICY IF EXISTS "Providers can manage own membership plans" ON public.membership_plans;
CREATE POLICY "Providers can manage own membership plans" ON public.membership_plans
FOR ALL
  USING (
    EXISTS (SELECT 1 FROM providers p WHERE p.id = membership_plans.provider_id AND public.auth_user_owns_provider(p.id))
  );

DROP POLICY IF EXISTS "Providers can view own finance transactions" ON public.finance_transactions;
CREATE POLICY "Providers can view own finance transactions" ON public.finance_transactions
FOR SELECT USING (
        auth.uid() IS NOT NULL AND
        EXISTS (
          SELECT 1 FROM bookings b
          JOIN providers p ON p.id = b.provider_id
          WHERE b.id = finance_transactions.booking_id
          AND (public.auth_user_owns_provider(p.id) OR EXISTS (
            SELECT 1 FROM provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          ))
        )
      );

DROP POLICY IF EXISTS "Providers can view own subscription orders" ON public.provider_subscription_orders;
CREATE POLICY "Providers can view own subscription orders" ON public.provider_subscription_orders
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_subscription_orders.provider_id
      AND (
        public.auth_user_owns_provider(p.id) OR
        EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can create own subscription orders" ON public.provider_subscription_orders;
CREATE POLICY "Providers can create own subscription orders" ON public.provider_subscription_orders
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_subscription_orders.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view own payout accounts" ON public.provider_payout_accounts;
CREATE POLICY "Providers can view own payout accounts" ON public.provider_payout_accounts
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_payout_accounts.provider_id
      AND (
        public.auth_user_owns_provider(p.id) OR
        EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Users can view disputes for their bookings" ON public.booking_disputes;
CREATE POLICY "Users can view disputes for their bookings" ON public.booking_disputes
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM bookings b
      WHERE b.id = booking_disputes.booking_id
      AND (
        b.customer_id = auth.uid()
        OR EXISTS (
          SELECT 1 FROM providers p
          WHERE p.id = b.provider_id
          AND (
            public.auth_user_owns_provider(p.id)
            OR EXISTS (
              SELECT 1 FROM provider_staff ps
              WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
            )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view custom requests for their provider" ON public.custom_requests;
CREATE POLICY "Providers can view custom requests for their provider" ON public.custom_requests
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_requests.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view attachments for their requests" ON public.custom_request_attachments;
CREATE POLICY "Providers can view attachments for their requests" ON public.custom_request_attachments
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM custom_requests r
      JOIN providers p ON p.id = r.provider_id
      WHERE r.id = custom_request_attachments.request_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can CRUD offers for their provider" ON public.custom_offers;
CREATE POLICY "Providers can CRUD offers for their provider" ON public.custom_offers
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_offers.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_offers.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view own travel fee settings" ON public.provider_travel_fee_settings;
CREATE POLICY "Providers can view own travel fee settings" ON public.provider_travel_fee_settings
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_travel_fee_settings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own travel fee settings" ON public.provider_travel_fee_settings;
CREATE POLICY "Providers can manage own travel fee settings" ON public.provider_travel_fee_settings
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_travel_fee_settings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can rate customers for own bookings" ON public.reviews;
CREATE POLICY "Providers can rate customers for own bookings" ON public.reviews
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = reviews.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
        AND EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = reviews.booking_id
            AND bookings.provider_id = reviews.provider_id
            AND bookings.status = 'completed'
        )
    )
    WITH CHECK (
        customer_rating IS NULL OR (customer_rating >= 1 AND customer_rating <= 5)
    );

DROP POLICY IF EXISTS "Providers can view customer ratings" ON public.reviews;
CREATE POLICY "Providers can view customer ratings" ON public.reviews
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = reviews.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own staff shifts" ON public.staff_shifts;
CREATE POLICY "Providers can view own staff shifts" ON public.staff_shifts
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_shifts.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage staff shifts" ON public.staff_shifts;
CREATE POLICY "Provider owners can manage staff shifts" ON public.staff_shifts
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_shifts.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own blocked time types" ON public.blocked_time_types;
CREATE POLICY "Providers can view own blocked time types" ON public.blocked_time_types
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = blocked_time_types.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage blocked time types" ON public.blocked_time_types;
CREATE POLICY "Provider owners can manage blocked time types" ON public.blocked_time_types
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = blocked_time_types.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own time blocks" ON public.time_blocks;
CREATE POLICY "Providers can view own time blocks" ON public.time_blocks
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = time_blocks.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage time blocks" ON public.time_blocks;
CREATE POLICY "Provider owners can manage time blocks" ON public.time_blocks
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = time_blocks.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own note templates" ON public.note_templates;
CREATE POLICY "Providers can manage own note templates" ON public.note_templates
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = note_templates.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own waitlist entries" ON public.waitlist_entries;
CREATE POLICY "Providers can manage own waitlist entries" ON public.waitlist_entries
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = waitlist_entries.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own resource groups" ON public.resource_groups;
CREATE POLICY "Providers can manage own resource groups" ON public.resource_groups
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = resource_groups.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own resources" ON public.resources;
CREATE POLICY "Providers can manage own resources" ON public.resources
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = resources.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own express booking links" ON public.express_booking_links;
CREATE POLICY "Providers can manage own express booking links" ON public.express_booking_links
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = express_booking_links.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own recurring appointments" ON public.recurring_appointments;
CREATE POLICY "Providers can manage own recurring appointments" ON public.recurring_appointments
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = recurring_appointments.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage automations" ON public.marketing_automations;
CREATE POLICY "Provider owners can manage automations" ON public.marketing_automations
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = marketing_automations.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own profile" ON public.providers;
CREATE POLICY "Providers can view own profile" ON public.providers
FOR SELECT
    USING (public.auth_user_owns_provider(providers.id));

DROP POLICY IF EXISTS "Providers can update own profile" ON public.providers;
CREATE POLICY "Providers can update own profile" ON public.providers
FOR UPDATE
    USING (public.auth_user_owns_provider(providers.id));

DROP POLICY IF EXISTS "Staff can view own profile" ON public.provider_staff;
CREATE POLICY "Staff can view own profile" ON public.provider_staff
FOR SELECT
    USING (public.auth_user_is_staff_row(provider_staff.id));

DROP POLICY IF EXISTS "Providers can create custom requests for their provider" ON public.custom_requests;
CREATE POLICY "Providers can create custom requests for their provider" ON public.custom_requests
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_requests.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can update custom requests for their provider" ON public.custom_requests;
CREATE POLICY "Providers can update custom requests for their provider" ON public.custom_requests
FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_requests.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = custom_requests.provider_id
      AND (
        public.auth_user_owns_provider(p.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff ps
          WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can manage own products" ON public.products;
CREATE POLICY "Providers can manage own products" ON public.products
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = products.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

-- Production never received migration 084, so this helper is missing there.
-- Path format: {timestamp}-{serviceId}/image.{ext}
CREATE OR REPLACE FUNCTION public.extract_service_id_from_path(path text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  first_segment text;
  parts text[];
  dash_pos int;
BEGIN
  parts := string_to_array(path, '/');
  IF array_length(parts, 1) < 1 THEN
    RETURN NULL;
  END IF;
  first_segment := parts[1];
  dash_pos := position('-' in first_segment);
  IF dash_pos > 0 THEN
    RETURN substring(first_segment from dash_pos + 1);
  END IF;
  RETURN NULL;
END;
$$;
GRANT EXECUTE ON FUNCTION public.extract_service_id_from_path(text) TO anon, authenticated, service_role;

DROP POLICY IF EXISTS "Providers can insert own service images" ON storage.objects;
CREATE POLICY "Providers can insert own service images" ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'service-images' AND
  EXISTS (
    SELECT 1 FROM offerings o
    JOIN providers p ON p.id = o.provider_id
    WHERE o.id::text = extract_service_id_from_path(name)
    AND public.auth_user_owns_provider(p.id)
  )
);

DROP POLICY IF EXISTS "Providers can update own service images" ON storage.objects;
CREATE POLICY "Providers can update own service images" ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'service-images' AND
  EXISTS (
    SELECT 1 FROM offerings o
    JOIN providers p ON p.id = o.provider_id
    WHERE o.id::text = extract_service_id_from_path(name)
    AND public.auth_user_owns_provider(p.id)
  )
)
WITH CHECK (
  bucket_id = 'service-images' AND
  EXISTS (
    SELECT 1 FROM offerings o
    JOIN providers p ON p.id = o.provider_id
    WHERE o.id::text = extract_service_id_from_path(name)
    AND public.auth_user_owns_provider(p.id)
  )
);

DROP POLICY IF EXISTS "Providers can delete own service images" ON storage.objects;
CREATE POLICY "Providers can delete own service images" ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'service-images' AND
  (
    EXISTS (
      SELECT 1 FROM offerings o
      JOIN providers p ON p.id = o.provider_id
      WHERE o.id::text = extract_service_id_from_path(name)
      AND public.auth_user_owns_provider(p.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
);

DROP POLICY IF EXISTS "Users can insert booking documents" ON storage.objects;
CREATE POLICY "Users can insert booking documents" ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'booking-documents' AND
  EXISTS (
    SELECT 1 FROM bookings
    WHERE id::text = extract_booking_id_from_path(name)
    AND (
      customer_id = auth.uid()
      OR
      EXISTS (
        SELECT 1 FROM providers
        WHERE id = provider_id
        AND public.auth_user_owns_provider(providers.id)
      )
    )
  )
);

DROP POLICY IF EXISTS "Users can update booking documents" ON storage.objects;
CREATE POLICY "Users can update booking documents" ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'booking-documents' AND
  EXISTS (
    SELECT 1 FROM bookings
    WHERE id::text = extract_booking_id_from_path(name)
    AND (
      customer_id = auth.uid()
      OR
      EXISTS (
        SELECT 1 FROM providers
        WHERE id = provider_id
        AND public.auth_user_owns_provider(providers.id)
      )
    )
  )
)
WITH CHECK (
  bucket_id = 'booking-documents' AND
  EXISTS (
    SELECT 1 FROM bookings
    WHERE id::text = extract_booking_id_from_path(name)
    AND (
      customer_id = auth.uid()
      OR
      EXISTS (
        SELECT 1 FROM providers
        WHERE id = provider_id
        AND public.auth_user_owns_provider(providers.id)
      )
    )
  )
);

DROP POLICY IF EXISTS "Users can delete booking documents" ON storage.objects;
CREATE POLICY "Users can delete booking documents" ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'booking-documents' AND
  (
    EXISTS (
      SELECT 1 FROM bookings
      WHERE id::text = extract_booking_id_from_path(name)
      AND (
        customer_id = auth.uid()
        OR
        EXISTS (
          SELECT 1 FROM providers
          WHERE id = provider_id
          AND public.auth_user_owns_provider(providers.id)
        )
      )
    )
    OR
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
);

DROP POLICY IF EXISTS "Users can read booking documents" ON storage.objects;
CREATE POLICY "Users can read booking documents" ON storage.objects
FOR SELECT
TO authenticated
USING (
  bucket_id = 'booking-documents' AND
  EXISTS (
    SELECT 1 FROM bookings
    WHERE id::text = extract_booking_id_from_path(name)
    AND (
      customer_id = auth.uid()
      OR
      EXISTS (
        SELECT 1 FROM providers
        WHERE id = provider_id
        AND public.auth_user_owns_provider(providers.id)
      )
    )
  )
);

DROP POLICY IF EXISTS "Providers can insert own gallery images" ON storage.objects;
CREATE POLICY "Providers can insert own gallery images" ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'provider-gallery' AND
  (
                                                                    
    EXISTS (
      SELECT 1 FROM providers
      WHERE id = extract_provider_id_from_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
                        
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
);

DROP POLICY IF EXISTS "Providers can update own gallery images" ON storage.objects;
CREATE POLICY "Providers can update own gallery images" ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'provider-gallery' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id = extract_provider_id_from_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
)
WITH CHECK (
  bucket_id = 'provider-gallery' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id = extract_provider_id_from_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
);

DROP POLICY IF EXISTS "Providers can delete own gallery images" ON storage.objects;
CREATE POLICY "Providers can delete own gallery images" ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'provider-gallery' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id = extract_provider_id_from_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM users
      WHERE id = auth.uid()
      AND role = 'superadmin'
    )
  )
);

DROP POLICY IF EXISTS "Providers can view own staff time cards" ON public.staff_time_cards;
CREATE POLICY "Providers can view own staff time cards" ON public.staff_time_cards
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_time_cards.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.id = staff_time_cards.staff_id
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage staff time cards" ON public.staff_time_cards;
CREATE POLICY "Provider owners can manage staff time cards" ON public.staff_time_cards
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_time_cards.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Staff can clock in/out themselves" ON public.staff_time_cards;
CREATE POLICY "Staff can clock in/out themselves" ON public.staff_time_cards
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM provider_staff
            WHERE provider_staff.id = staff_time_cards.staff_id
            AND public.auth_user_is_staff_row(provider_staff.id)
            AND provider_staff.time_clock_enabled = true
        )
    );

DROP POLICY IF EXISTS "Providers can view own staff days off" ON public.staff_days_off;
CREATE POLICY "Providers can view own staff days off" ON public.staff_days_off
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_days_off.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.id = staff_days_off.staff_id
                ))
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage staff days off" ON public.staff_days_off;
CREATE POLICY "Provider owners can manage staff days off" ON public.staff_days_off
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = staff_days_off.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own paystack subaccounts" ON public.provider_paystack_subaccounts;
CREATE POLICY "Providers can view own paystack subaccounts" ON public.provider_paystack_subaccounts
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_paystack_subaccounts.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view payment transactions for own bookings" ON public.payment_transactions;
CREATE POLICY "Providers can view payment transactions for own bookings" ON public.payment_transactions
FOR SELECT
    USING (
        booking_id IS NOT NULL AND
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = payment_transactions.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own cancellation policies" ON public.cancellation_policies;
CREATE POLICY "Providers can manage own cancellation policies" ON public.cancellation_policies
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = cancellation_policies.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view tokens for their bookings" ON public.portal_tokens;
CREATE POLICY "Providers can view tokens for their bookings" ON public.portal_tokens
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = portal_tokens.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view own group bookings" ON public.group_bookings;
CREATE POLICY "Providers can view own group bookings" ON public.group_bookings
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = group_bookings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own group bookings" ON public.group_bookings;
CREATE POLICY "Providers can manage own group bookings" ON public.group_bookings
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = group_bookings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view participants of own group bookings" ON public.booking_participants;
CREATE POLICY "Providers can view participants of own group bookings" ON public.booking_participants
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM group_bookings
            JOIN providers ON providers.id = group_bookings.provider_id
            WHERE group_bookings.id = booking_participants.group_booking_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view resources for own bookings" ON public.booking_resources;
CREATE POLICY "Providers can view resources for own bookings" ON public.booking_resources
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            JOIN providers ON providers.id = bookings.provider_id
            WHERE bookings.id = booking_resources.booking_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view audit logs for their bookings" ON public.booking_audit_log;
CREATE POLICY "Providers can view audit logs for their bookings" ON public.booking_audit_log
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM bookings
      WHERE bookings.id = booking_audit_log.booking_id
      AND bookings.provider_id IN (
        SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        UNION
        SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      )
    )
  );

DROP POLICY IF EXISTS "Users can view booking products for accessible bookings" ON public.booking_products;
CREATE POLICY "Users can view booking products for accessible bookings" ON public.booking_products
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_products.booking_id
            AND (
                                                       
                bookings.customer_id = auth.uid() 
                OR
                                                                      
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                                                                               
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
                OR
                                                   
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can create booking products for accessible bookings" ON public.booking_products;
CREATE POLICY "Users can create booking products for accessible bookings" ON public.booking_products
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_products.booking_id
            AND (
                bookings.customer_id = auth.uid() 
                OR
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND public.auth_user_owns_provider(providers.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Users can update booking products for accessible bookings" ON public.booking_products;
CREATE POLICY "Users can update booking products for accessible bookings" ON public.booking_products
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_products.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Users can delete booking products for accessible bookings" ON public.booking_products;
CREATE POLICY "Users can delete booking products for accessible bookings" ON public.booking_products
FOR DELETE
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_products.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND public.auth_user_owns_provider(providers.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view their own campaigns" ON public.marketing_campaigns;
CREATE POLICY "Providers can view their own campaigns" ON public.marketing_campaigns
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can create their own campaigns" ON public.marketing_campaigns;
CREATE POLICY "Providers can create their own campaigns" ON public.marketing_campaigns
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can update their own campaigns" ON public.marketing_campaigns;
CREATE POLICY "Providers can update their own campaigns" ON public.marketing_campaigns
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can delete their own campaigns" ON public.marketing_campaigns;
CREATE POLICY "Providers can delete their own campaigns" ON public.marketing_campaigns
FOR DELETE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view their own report schedules" ON public.report_schedules;
CREATE POLICY "Providers can view their own report schedules" ON public.report_schedules
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can create their own report schedules" ON public.report_schedules;
CREATE POLICY "Providers can create their own report schedules" ON public.report_schedules
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
    AND created_by = auth.uid()
  );

DROP POLICY IF EXISTS "Providers can update their own report schedules" ON public.report_schedules;
CREATE POLICY "Providers can update their own report schedules" ON public.report_schedules
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can delete their own report schedules" ON public.report_schedules;
CREATE POLICY "Providers can delete their own report schedules" ON public.report_schedules
FOR DELETE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view customer memberships" ON public.customer_memberships;
CREATE POLICY "Providers can view customer memberships" ON public.customer_memberships
FOR SELECT
    USING (
        provider_id IS NOT NULL AND
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = customer_memberships.provider_id
            AND (
                public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view customer points" ON public.loyalty_points_ledger;
CREATE POLICY "Providers can view customer points" ON public.loyalty_points_ledger
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = loyalty_points_ledger.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND (
                    public.auth_user_owns_provider(providers.id) OR
                    EXISTS (
                        SELECT 1 FROM provider_staff
                        WHERE provider_staff.provider_id = providers.id
                        AND public.auth_user_is_staff_row(provider_staff.id)
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view redemptions" ON public.loyalty_point_redemptions;
CREATE POLICY "Providers can view redemptions" ON public.loyalty_point_redemptions
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = loyalty_point_redemptions.booking_id
            AND EXISTS (
                SELECT 1 FROM providers
                WHERE providers.id = bookings.provider_id
                AND (
                    public.auth_user_owns_provider(providers.id) OR
                    EXISTS (
                        SELECT 1 FROM provider_staff
                        WHERE provider_staff.provider_id = providers.id
                        AND public.auth_user_is_staff_row(provider_staff.id)
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own routes" ON public.travel_routes;
CREATE POLICY "Providers can manage own routes" ON public.travel_routes
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = travel_routes.provider_id
            AND (
                public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view own route segments" ON public.route_segments;
CREATE POLICY "Providers can view own route segments" ON public.route_segments
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM travel_routes
            JOIN providers ON providers.id = travel_routes.provider_id
            WHERE travel_routes.id = route_segments.route_id
            AND (
                public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view their own Yoco integration" ON public.provider_yoco_integrations;
CREATE POLICY "Providers can view their own Yoco integration" ON public.provider_yoco_integrations
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can update their own Yoco integration" ON public.provider_yoco_integrations;
CREATE POLICY "Providers can update their own Yoco integration" ON public.provider_yoco_integrations
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own Yoco devices" ON public.provider_yoco_devices;
CREATE POLICY "Providers can view their own Yoco devices" ON public.provider_yoco_devices
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage their own Yoco devices" ON public.provider_yoco_devices;
CREATE POLICY "Providers can manage their own Yoco devices" ON public.provider_yoco_devices
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own Yoco terminals" ON public.provider_yoco_terminals;
CREATE POLICY "Providers can view their own Yoco terminals" ON public.provider_yoco_terminals
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage their own Yoco terminals" ON public.provider_yoco_terminals;
CREATE POLICY "Providers can manage their own Yoco terminals" ON public.provider_yoco_terminals
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own Yoco payments" ON public.provider_yoco_payments;
CREATE POLICY "Providers can view their own Yoco payments" ON public.provider_yoco_payments
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can create their own Yoco payments" ON public.provider_yoco_payments;
CREATE POLICY "Providers can create their own Yoco payments" ON public.provider_yoco_payments
FOR INSERT
    WITH CHECK (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own roles" ON public.provider_roles;
CREATE POLICY "Providers can view their own roles" ON public.provider_roles
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage their own roles" ON public.provider_roles;
CREATE POLICY "Providers can manage their own roles" ON public.provider_roles
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff 
            WHERE public.auth_user_is_staff_row(provider_staff.id) 
            AND (role = 'owner' OR is_admin = true)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own sales" ON public.sales;
CREATE POLICY "Providers can view their own sales" ON public.sales
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can create their own sales" ON public.sales;
CREATE POLICY "Providers can create their own sales" ON public.sales
FOR INSERT
    WITH CHECK (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can update their own sales" ON public.sales;
CREATE POLICY "Providers can update their own sales" ON public.sales
FOR UPDATE
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can delete their own sales" ON public.sales;
CREATE POLICY "Providers can delete their own sales" ON public.sales
FOR DELETE
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view sale items for their sales" ON public.sale_items;
CREATE POLICY "Providers can view sale items for their sales" ON public.sale_items
FOR SELECT
    USING (
        sale_id IN (
            SELECT id FROM sales WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can create sale items for their sales" ON public.sale_items;
CREATE POLICY "Providers can create sale items for their sales" ON public.sale_items
FOR INSERT
    WITH CHECK (
        sale_id IN (
            SELECT id FROM sales WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can update sale items for their sales" ON public.sale_items;
CREATE POLICY "Providers can update sale items for their sales" ON public.sale_items
FOR UPDATE
    USING (
        sale_id IN (
            SELECT id FROM sales WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can delete sale items for their sales" ON public.sale_items;
CREATE POLICY "Providers can delete sale items for their sales" ON public.sale_items
FOR DELETE
    USING (
        sale_id IN (
            SELECT id FROM sales WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view own email integrations" ON public.provider_email_integrations;
CREATE POLICY "Providers can view own email integrations" ON public.provider_email_integrations
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can create own email integrations" ON public.provider_email_integrations;
CREATE POLICY "Providers can create own email integrations" ON public.provider_email_integrations
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can update own email integrations" ON public.provider_email_integrations;
CREATE POLICY "Providers can update own email integrations" ON public.provider_email_integrations
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can delete own email integrations" ON public.provider_email_integrations;
CREATE POLICY "Providers can delete own email integrations" ON public.provider_email_integrations
FOR DELETE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view own twilio integrations" ON public.provider_twilio_integrations;
CREATE POLICY "Providers can view own twilio integrations" ON public.provider_twilio_integrations
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can create own twilio integrations" ON public.provider_twilio_integrations;
CREATE POLICY "Providers can create own twilio integrations" ON public.provider_twilio_integrations
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can update own twilio integrations" ON public.provider_twilio_integrations;
CREATE POLICY "Providers can update own twilio integrations" ON public.provider_twilio_integrations
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can delete own twilio integrations" ON public.provider_twilio_integrations;
CREATE POLICY "Providers can delete own twilio integrations" ON public.provider_twilio_integrations
FOR DELETE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can manage own calendar syncs" ON public.calendar_syncs;
CREATE POLICY "Providers can manage own calendar syncs" ON public.calendar_syncs
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = calendar_syncs.provider_id
            AND (
                public.auth_user_owns_provider(providers.id)
                OR EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.is_active = true
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view own staff-location assignments" ON public.provider_staff_locations;
CREATE POLICY "Providers can view own staff-location assignments" ON public.provider_staff_locations
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM provider_staff ps
            JOIN providers p ON p.id = ps.provider_id
            WHERE ps.id = provider_staff_locations.staff_id
            AND (
                public.auth_user_owns_provider(p.id)
                OR EXISTS (
                    SELECT 1 FROM provider_staff ps2
                    WHERE ps2.provider_id = p.id
                    AND public.auth_user_is_staff_row(ps2.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can create own staff-location assignments" ON public.provider_staff_locations;
CREATE POLICY "Providers can create own staff-location assignments" ON public.provider_staff_locations
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM provider_staff ps
            JOIN providers p ON p.id = ps.provider_id
            WHERE ps.id = provider_staff_locations.staff_id
            AND public.auth_user_owns_provider(p.id)
        )
    );

DROP POLICY IF EXISTS "Providers can update own staff-location assignments" ON public.provider_staff_locations;
CREATE POLICY "Providers can update own staff-location assignments" ON public.provider_staff_locations
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM provider_staff ps
            JOIN providers p ON p.id = ps.provider_id
            WHERE ps.id = provider_staff_locations.staff_id
            AND public.auth_user_owns_provider(p.id)
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM provider_staff ps
            JOIN providers p ON p.id = ps.provider_id
            WHERE ps.id = provider_staff_locations.staff_id
            AND public.auth_user_owns_provider(p.id)
        )
    );

DROP POLICY IF EXISTS "Providers can delete own staff-location assignments" ON public.provider_staff_locations;
CREATE POLICY "Providers can delete own staff-location assignments" ON public.provider_staff_locations
FOR DELETE
    USING (
        EXISTS (
            SELECT 1 FROM provider_staff ps
            JOIN providers p ON p.id = ps.provider_id
            WHERE ps.id = provider_staff_locations.staff_id
            AND public.auth_user_owns_provider(p.id)
        )
    );

DROP POLICY IF EXISTS "Providers can create ratings for own bookings" ON public.provider_client_ratings;
CREATE POLICY "Providers can create ratings for own bookings" ON public.provider_client_ratings
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_client_ratings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        ) AND
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = provider_client_ratings.booking_id
            AND bookings.provider_id = provider_client_ratings.provider_id
            AND bookings.status IN ('completed', 'no_show')
        )
    );

DROP POLICY IF EXISTS "Providers can view own ratings" ON public.provider_client_ratings;
CREATE POLICY "Providers can view own ratings" ON public.provider_client_ratings
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_client_ratings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can update own ratings" ON public.provider_client_ratings;
CREATE POLICY "Providers can update own ratings" ON public.provider_client_ratings
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_client_ratings.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view their own payment methods" ON public.provider_payment_methods;
CREATE POLICY "Providers can view their own payment methods" ON public.provider_payment_methods
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_payment_methods.provider_id
            AND (
                public.auth_user_owns_provider(providers.id)
                OR EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.is_active = true
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage their own payment methods" ON public.provider_payment_methods;
CREATE POLICY "Providers can manage their own payment methods" ON public.provider_payment_methods
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_payment_methods.provider_id
            AND (
                public.auth_user_owns_provider(providers.id)
                OR EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.is_active = true
                    AND provider_staff.role IN ('provider_owner', 'provider_manager')
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can view their own invoices" ON public.provider_invoices;
CREATE POLICY "Providers can view their own invoices" ON public.provider_invoices
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_invoices.provider_id
            AND (
                public.auth_user_owns_provider(providers.id)
                OR EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                    AND provider_staff.is_active = true
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own cancellation reasons" ON public.cancellation_reasons;
CREATE POLICY "Providers can manage own cancellation reasons" ON public.cancellation_reasons
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = cancellation_reasons.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own referral sources" ON public.referral_sources;
CREATE POLICY "Providers can manage own referral sources" ON public.referral_sources
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = referral_sources.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can view their own service zones" ON public.service_zones;
CREATE POLICY "Providers can view their own service zones" ON public.service_zones
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = service_zones.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can insert their own service zones" ON public.service_zones;
CREATE POLICY "Providers can insert their own service zones" ON public.service_zones
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = service_zones.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can update their own service zones" ON public.service_zones;
CREATE POLICY "Providers can update their own service zones" ON public.service_zones
FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = service_zones.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can delete their own service zones" ON public.service_zones;
CREATE POLICY "Providers can delete their own service zones" ON public.service_zones
FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = service_zones.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view their own location updates" ON public.provider_location_updates;
CREATE POLICY "Providers can view their own location updates" ON public.provider_location_updates
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_location_updates.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can insert their own location updates" ON public.provider_location_updates;
CREATE POLICY "Providers can insert their own location updates" ON public.provider_location_updates
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_location_updates.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view their own zone selections" ON public.provider_zone_selections;
CREATE POLICY "Providers can view their own zone selections" ON public.provider_zone_selections
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_zone_selections.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can insert their own zone selections" ON public.provider_zone_selections;
CREATE POLICY "Providers can insert their own zone selections" ON public.provider_zone_selections
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_zone_selections.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can update their own zone selections" ON public.provider_zone_selections;
CREATE POLICY "Providers can update their own zone selections" ON public.provider_zone_selections
FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_zone_selections.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can delete their own zone selections" ON public.provider_zone_selections;
CREATE POLICY "Providers can delete their own zone selections" ON public.provider_zone_selections
FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = provider_zone_selections.provider_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
          AND provider_staff.role IN ('owner', 'admin', 'manager')
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers can view own VAT reminders" ON public.vat_remittance_reminders;
CREATE POLICY "Providers can view own VAT reminders" ON public.vat_remittance_reminders
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = vat_remittance_reminders.provider_id
      AND public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view their own product categories" ON public.provider_product_categories;
CREATE POLICY "Providers can view their own product categories" ON public.provider_product_categories
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can create their own product categories" ON public.provider_product_categories;
CREATE POLICY "Providers can create their own product categories" ON public.provider_product_categories
FOR INSERT
    WITH CHECK (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can update their own product categories" ON public.provider_product_categories;
CREATE POLICY "Providers can update their own product categories" ON public.provider_product_categories
FOR UPDATE
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can delete their own product categories" ON public.provider_product_categories;
CREATE POLICY "Providers can delete their own product categories" ON public.provider_product_categories
FOR DELETE
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own points" ON public.provider_points;
CREATE POLICY "Providers can view own points" ON public.provider_points
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_points.provider_id
      AND (public.auth_user_owns_provider(p.id) OR
           EXISTS (SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)))
    )
  );

DROP POLICY IF EXISTS "Providers can view own transactions" ON public.provider_point_transactions;
CREATE POLICY "Providers can view own transactions" ON public.provider_point_transactions
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_point_transactions.provider_id
      AND (public.auth_user_owns_provider(p.id) OR
           EXISTS (SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)))
    )
  );

DROP POLICY IF EXISTS "Providers can view own milestones" ON public.provider_milestones;
CREATE POLICY "Providers can view own milestones" ON public.provider_milestones
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_milestones.provider_id
      AND (public.auth_user_owns_provider(p.id) OR
           EXISTS (SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)))
    )
  );

DROP POLICY IF EXISTS "staff_schedules_provider_access" ON public.staff_schedules;
CREATE POLICY "staff_schedules_provider_access" ON public.staff_schedules
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = staff_schedules.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "staff_time_off_provider_access" ON public.staff_time_off;
CREATE POLICY "staff_time_off_provider_access" ON public.staff_time_off
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = staff_time_off.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "staff_services_provider_access" ON public.staff_services;
CREATE POLICY "staff_services_provider_access" ON public.staff_services
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = staff_services.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "time_blocks_provider_access" ON public.time_blocks;
CREATE POLICY "time_blocks_provider_access" ON public.time_blocks
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = time_blocks.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "offering_locations_provider_access" ON public.offering_locations;
CREATE POLICY "offering_locations_provider_access" ON public.offering_locations
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = offering_locations.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "Providers and superadmins can create booking services" ON public.booking_services;
CREATE POLICY "Providers and superadmins can create booking services" ON public.booking_services
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_services.booking_id
            AND (
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
                OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers and superadmins can update booking services" ON public.booking_services;
CREATE POLICY "Providers and superadmins can update booking services" ON public.booking_services
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_services.booking_id
            AND (
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
                OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers and superadmins can delete booking services" ON public.booking_services;
CREATE POLICY "Providers and superadmins can delete booking services" ON public.booking_services
FOR DELETE
    USING (
        EXISTS (
            SELECT 1 FROM bookings
            WHERE bookings.id = booking_services.booking_id
            AND (
                EXISTS (
                    SELECT 1 FROM providers
                    WHERE providers.id = bookings.provider_id
                    AND (public.auth_user_owns_provider(providers.id) OR
                         EXISTS (
                             SELECT 1 FROM provider_staff
                             WHERE provider_staff.provider_id = providers.id
                             AND public.auth_user_is_staff_row(provider_staff.id)
                         ))
                )
                OR
                EXISTS (
                    SELECT 1 FROM users
                    WHERE users.id = auth.uid()
                    AND users.role = 'superadmin'
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can manage own settings" ON public.provider_online_booking_settings;
CREATE POLICY "Providers can manage own settings" ON public.provider_online_booking_settings
FOR ALL USING (
    provider_id IN (SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id))
    OR provider_id IN (SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "Provider owners can manage pay runs" ON public.provider_pay_runs;
CREATE POLICY "Provider owners can manage pay runs" ON public.provider_pay_runs
FOR ALL
    USING (
        provider_id IN (SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id))
    );

DROP POLICY IF EXISTS "Provider owners can manage pay run items" ON public.provider_pay_run_items;
CREATE POLICY "Provider owners can manage pay run items" ON public.provider_pay_run_items
FOR ALL
    USING (
        pay_run_id IN (
            SELECT id FROM provider_pay_runs
            WHERE provider_id IN (SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id))
        )
    );

DROP POLICY IF EXISTS "Staff can view own pay run items" ON public.provider_pay_run_items;
CREATE POLICY "Staff can view own pay run items" ON public.provider_pay_run_items
FOR SELECT
    USING (
        staff_id IN (
            SELECT id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view commission tiers for their staff" ON public.provider_staff_commission_tiers;
CREATE POLICY "Providers can view commission tiers for their staff" ON public.provider_staff_commission_tiers
FOR SELECT
    USING (
        staff_id IN (
            SELECT id FROM provider_staff
            WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage commission tiers" ON public.provider_staff_commission_tiers;
CREATE POLICY "Provider owners can manage commission tiers" ON public.provider_staff_commission_tiers
FOR ALL
    USING (
        staff_id IN (
            SELECT id FROM provider_staff
            WHERE provider_id IN (SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id))
        )
    );

DROP POLICY IF EXISTS "Providers can view tip allocations" ON public.booking_tip_allocations;
CREATE POLICY "Providers can view tip allocations" ON public.booking_tip_allocations
FOR SELECT
    USING (
        booking_id IN (
            SELECT id FROM bookings
            WHERE provider_id IN (
                SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
                UNION
                SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
            )
        )
    );

DROP POLICY IF EXISTS "Provider owners can manage tip allocations" ON public.booking_tip_allocations;
CREATE POLICY "Provider owners can manage tip allocations" ON public.booking_tip_allocations
FOR ALL
    USING (
        booking_id IN (
            SELECT id FROM bookings
            WHERE provider_id IN (SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own explore posts" ON public.explore_posts;
CREATE POLICY "Providers can manage own explore posts" ON public.explore_posts
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff
            WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
        )
    )
    WITH CHECK (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff
            WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
        )
    );

DROP POLICY IF EXISTS "Providers can insert own explore posts media" ON storage.objects;
CREATE POLICY "Providers can insert own explore posts media" ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'explore-posts' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM provider_staff
      WHERE provider_id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_is_staff_row(provider_staff.id)
      AND is_active = true
    )
  )
);

DROP POLICY IF EXISTS "Providers can update own explore posts media" ON storage.objects;
CREATE POLICY "Providers can update own explore posts media" ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'explore-posts' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM provider_staff
      WHERE provider_id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_is_staff_row(provider_staff.id)
      AND is_active = true
    )
  )
)
WITH CHECK (
  bucket_id = 'explore-posts' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM provider_staff
      WHERE provider_id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_is_staff_row(provider_staff.id)
      AND is_active = true
    )
  )
);

DROP POLICY IF EXISTS "Providers can delete own explore posts media" ON storage.objects;
CREATE POLICY "Providers can delete own explore posts media" ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'explore-posts' AND
  (
    EXISTS (
      SELECT 1 FROM providers
      WHERE id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_owns_provider(providers.id)
    )
    OR
    EXISTS (
      SELECT 1 FROM provider_staff
      WHERE provider_id::text = extract_provider_id_from_explore_path(name)
      AND public.auth_user_is_staff_row(provider_staff.id)
      AND is_active = true
    )
    OR
    EXISTS (SELECT 1 FROM users WHERE id = auth.uid() AND role = 'superadmin')
  )
);

DROP POLICY IF EXISTS "Providers can view own payment transactions" ON public.payment_transactions;
CREATE POLICY "Providers can view own payment transactions" ON public.payment_transactions
FOR SELECT USING (
        auth.uid() IS NOT NULL AND
        EXISTS (
          SELECT 1 FROM bookings b
          JOIN providers p ON p.id = b.provider_id
          WHERE b.id = payment_transactions.booking_id
          AND (public.auth_user_owns_provider(p.id) OR EXISTS (
            SELECT 1 FROM provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          ))
        )
      );

DROP POLICY IF EXISTS "Providers can view payments for their bookings" ON public.payments;
CREATE POLICY "Providers can view payments for their bookings" ON public.payments
FOR SELECT USING (
        auth.uid() IS NOT NULL AND
        payments.provider_id IS NOT NULL AND
        EXISTS (
          SELECT 1 FROM providers p
          WHERE p.id = payments.provider_id
          AND (public.auth_user_owns_provider(p.id) OR EXISTS (
            SELECT 1 FROM provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          ))
        )
      );

DROP POLICY IF EXISTS "Providers can view their orders" ON public.product_orders;
CREATE POLICY "Providers can view their orders" ON public.product_orders
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can update their orders" ON public.product_orders;
CREATE POLICY "Providers can update their orders" ON public.product_orders
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Order items visible to order participants" ON public.product_order_items;
CREATE POLICY "Order items visible to order participants" ON public.product_order_items
FOR SELECT
  USING (
    order_id IN (
      SELECT id FROM product_orders
      WHERE customer_id = auth.uid()
         OR provider_id IN (
              SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
              UNION
              SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
            )
    )
  );

DROP POLICY IF EXISTS "Providers can respond to reviews" ON public.product_reviews;
CREATE POLICY "Providers can respond to reviews" ON public.product_reviews
FOR UPDATE
  USING (
    product_id IN (
      SELECT p.id FROM products p
      JOIN providers pr ON pr.id = p.provider_id
      WHERE public.auth_user_owns_provider(pr.id)
    )
  );

DROP POLICY IF EXISTS "Providers manage own shipping config" ON public.provider_shipping_config;
CREATE POLICY "Providers manage own shipping config" ON public.provider_shipping_config
FOR ALL
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  )
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can view their return requests" ON public.product_return_requests;
CREATE POLICY "Providers can view their return requests" ON public.product_return_requests
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can update return requests" ON public.product_return_requests;
CREATE POLICY "Providers can update return requests" ON public.product_return_requests
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can manage own forms" ON public.provider_forms;
CREATE POLICY "Providers can manage own forms" ON public.provider_forms
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_forms.provider_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage own form fields" ON public.provider_form_fields;
CREATE POLICY "Providers can manage own form fields" ON public.provider_form_fields
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM provider_forms
            JOIN providers ON providers.id = provider_forms.provider_id
            WHERE provider_forms.id = provider_form_fields.form_id
            AND (public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                ))
        )
    );

DROP POLICY IF EXISTS "Providers can manage addon_locations for own addons" ON public.addon_locations;
CREATE POLICY "Providers can manage addon_locations for own addons" ON public.addon_locations
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM service_addons sa
      JOIN providers p ON p.id = sa.provider_id
      WHERE sa.id = addon_locations.addon_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
      ))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM service_addons sa
      JOIN providers p ON p.id = sa.provider_id
      WHERE sa.id = addon_locations.addon_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
      ))
    )
  );

DROP POLICY IF EXISTS "Providers can manage package_locations for own packages" ON public.package_locations;
CREATE POLICY "Providers can manage package_locations for own packages" ON public.package_locations
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM service_packages sp
      JOIN providers p ON p.id = sp.provider_id
      WHERE sp.id = package_locations.package_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
      ))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM service_packages sp
      JOIN providers p ON p.id = sp.provider_id
      WHERE sp.id = package_locations.package_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
      ))
    )
  );

DROP POLICY IF EXISTS "Providers can view own verification status" ON public.provider_verification_status;
CREATE POLICY "Providers can view own verification status" ON public.provider_verification_status
FOR SELECT
  USING (
    EXISTS (SELECT 1 FROM providers WHERE providers.id = provider_verification_status.provider_id AND public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "Providers can manage own ads_campaigns" ON public.ads_campaigns;
CREATE POLICY "Providers can manage own ads_campaigns" ON public.ads_campaigns
FOR ALL
  USING (
    EXISTS (SELECT 1 FROM providers WHERE providers.id = ads_campaigns.provider_id AND public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "Providers can manage own provider_service_area" ON public.provider_service_area;
CREATE POLICY "Providers can manage own provider_service_area" ON public.provider_service_area
FOR ALL
  USING (
    EXISTS (SELECT 1 FROM providers WHERE providers.id = provider_service_area.provider_id AND public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "Providers can view own ads_events" ON public.ads_events;
CREATE POLICY "Providers can view own ads_events" ON public.ads_events
FOR SELECT
  USING (
    EXISTS (SELECT 1 FROM providers WHERE providers.id = ads_events.provider_id AND public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "Providers can view own ads_budget_orders" ON public.ads_budget_orders;
CREATE POLICY "Providers can view own ads_budget_orders" ON public.ads_budget_orders
FOR SELECT
  USING (EXISTS (SELECT 1 FROM providers WHERE providers.id = ads_budget_orders.provider_id AND public.auth_user_owns_provider(providers.id)));

DROP POLICY IF EXISTS "Providers can manage offering_resources for own offerings" ON public.offering_resources;
CREATE POLICY "Providers can manage offering_resources for own offerings" ON public.offering_resources
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM offerings o
            JOIN providers p ON p.id = o.provider_id
            WHERE o.id = offering_resources.offering_id
            AND (public.auth_user_owns_provider(p.id) OR EXISTS (
                SELECT 1 FROM provider_staff ps
                WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
            ))
        )
    )
    WITH CHECK (
                                                                                      
        EXISTS (
            SELECT 1 FROM offerings o
            JOIN providers p ON p.id = o.provider_id
            JOIN resources r ON r.id = offering_resources.resource_id AND r.provider_id = p.id
            WHERE o.id = offering_resources.offering_id
            AND (public.auth_user_owns_provider(p.id) OR EXISTS (
                SELECT 1 FROM provider_staff ps
                WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
            ))
        )
    );

DROP POLICY IF EXISTS "Providers can select own provider on_demand_requests" ON public.on_demand_requests;
CREATE POLICY "Providers can select own provider on_demand_requests" ON public.on_demand_requests
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can update own provider requested row for accept/decline" ON public.on_demand_requests;
CREATE POLICY "Providers can update own provider requested row for accept/decline" ON public.on_demand_requests
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
    AND status = 'requested'
    AND (expires_at IS NULL OR expires_at > NOW())
  )
  WITH CHECK (
    provider_id IN (
      SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
  );

DROP POLICY IF EXISTS "Providers can insert own route segments" ON public.route_segments;
CREATE POLICY "Providers can insert own route segments" ON public.route_segments
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM travel_routes
            JOIN providers ON providers.id = travel_routes.provider_id
            WHERE travel_routes.id = route_segments.route_id
            AND (
                public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers can update own route segments" ON public.route_segments;
CREATE POLICY "Providers can update own route segments" ON public.route_segments
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM travel_routes
            JOIN providers ON providers.id = travel_routes.provider_id
            WHERE travel_routes.id = route_segments.route_id
            AND (
                public.auth_user_owns_provider(providers.id) OR
                EXISTS (
                    SELECT 1 FROM provider_staff
                    WHERE provider_staff.provider_id = providers.id
                    AND public.auth_user_is_staff_row(provider_staff.id)
                )
            )
        )
    );

DROP POLICY IF EXISTS "Providers insert own provider_location_events" ON public.provider_location_events;
CREATE POLICY "Providers insert own provider_location_events" ON public.provider_location_events
FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_location_events.provider_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps
        WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id) AND ps.is_active = true
      ))
    )
  );

DROP POLICY IF EXISTS "Providers select own provider_location_events" ON public.provider_location_events;
CREATE POLICY "Providers select own provider_location_events" ON public.provider_location_events
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = provider_location_events.provider_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps
        WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id) AND ps.is_active = true
      ))
    )
  );

DROP POLICY IF EXISTS "Providers select own booking_tracking_state" ON public.booking_tracking_state;
CREATE POLICY "Providers select own booking_tracking_state" ON public.booking_tracking_state
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM bookings b
      JOIN providers p ON p.id = b.provider_id
      WHERE b.id = booking_tracking_state.booking_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (
        SELECT 1 FROM provider_staff ps
        WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id) AND ps.is_active = true
      ))
    )
  );

DROP POLICY IF EXISTS "Providers can view their own Yoco webhooks" ON public.provider_yoco_webhooks;
CREATE POLICY "Providers can view their own Yoco webhooks" ON public.provider_yoco_webhooks
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage their own Yoco webhooks" ON public.provider_yoco_webhooks;
CREATE POLICY "Providers can manage their own Yoco webhooks" ON public.provider_yoco_webhooks
FOR ALL
    USING (
        provider_id IN (
            SELECT id FROM providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can manage own promotions" ON public.promotions;
CREATE POLICY "Providers can manage own promotions" ON public.promotions
FOR ALL
  USING (
    provider_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = promotions.provider_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)))
    )
  )
  WITH CHECK (
    provider_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = promotions.provider_id
      AND (public.auth_user_owns_provider(p.id) OR EXISTS (SELECT 1 FROM provider_staff ps WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)))
    )
  );

DROP POLICY IF EXISTS "Providers upload own product images" ON storage.objects;
CREATE POLICY "Providers upload own product images" ON storage.objects
FOR INSERT
      TO authenticated
      WITH CHECK (
        bucket_id = 'product-images'
        AND (
                                                                          
          auth.jwt() ->> 'role' = 'service_role'
          OR (
                                                                                
                                                                                         
                                                                            
            EXISTS (
              SELECT 1 FROM public.providers p
              WHERE public.auth_user_owns_provider(p.id)
                AND (storage.foldername(name))[1] = p.id::text
              UNION
              SELECT 1 FROM public.provider_staff ps
              WHERE public.auth_user_is_staff_row(ps.id)
                AND (storage.foldername(name))[1] = ps.provider_id::text
            )
          )
        )
      );

DROP POLICY IF EXISTS "Providers update own product images" ON storage.objects;
CREATE POLICY "Providers update own product images" ON storage.objects
FOR UPDATE
      TO authenticated
      USING (
        bucket_id = 'product-images'
        AND (
          auth.jwt() ->> 'role' = 'service_role'
          OR EXISTS (
            SELECT 1 FROM public.providers p
            WHERE public.auth_user_owns_provider(p.id)
              AND (storage.foldername(name))[1] = p.id::text
            UNION
            SELECT 1 FROM public.provider_staff ps
            WHERE public.auth_user_is_staff_row(ps.id)
              AND (storage.foldername(name))[1] = ps.provider_id::text
          )
        )
      );

DROP POLICY IF EXISTS "Providers delete own product images" ON storage.objects;
CREATE POLICY "Providers delete own product images" ON storage.objects
FOR DELETE
      TO authenticated
      USING (
        bucket_id = 'product-images'
        AND (
          auth.jwt() ->> 'role' = 'service_role'
          OR EXISTS (
            SELECT 1 FROM public.providers p
            WHERE public.auth_user_owns_provider(p.id)
              AND (storage.foldername(name))[1] = p.id::text
            UNION
            SELECT 1 FROM public.provider_staff ps
            WHERE public.auth_user_is_staff_row(ps.id)
              AND (storage.foldername(name))[1] = ps.provider_id::text
          )
        )
      );

DROP POLICY IF EXISTS "Providers can view own tip settings" ON public.provider_tip_settings;
CREATE POLICY "Providers can view own tip settings" ON public.provider_tip_settings
FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM public.providers p
          WHERE p.id = provider_tip_settings.provider_id
            AND (
              public.auth_user_owns_provider(p.id)
              OR EXISTS (
                SELECT 1 FROM public.provider_staff ps
                WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
              )
            )
        )
      );

DROP POLICY IF EXISTS "Provider owners can manage tip settings" ON public.provider_tip_settings;
CREATE POLICY "Provider owners can manage tip settings" ON public.provider_tip_settings
FOR ALL
      USING (
        EXISTS (
          SELECT 1 FROM public.providers p
          WHERE p.id = provider_tip_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
      );

DROP POLICY IF EXISTS "Providers can view own automation executions" ON public.automation_executions;
CREATE POLICY "Providers can view own automation executions" ON public.automation_executions
FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM public.marketing_automations ma
          JOIN public.providers p ON p.id = ma.provider_id
          WHERE ma.id = automation_executions.automation_id
            AND (
              public.auth_user_owns_provider(p.id)
              OR EXISTS (
                SELECT 1 FROM public.provider_staff ps
                WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
              )
            )
        )
      );

DROP POLICY IF EXISTS "Providers manage booking notes for own bookings" ON public.booking_notes;
CREATE POLICY "Providers manage booking notes for own bookings" ON public.booking_notes
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM public.bookings b
            WHERE b.id = booking_notes.booking_id
              AND b.provider_id = booking_notes.provider_id
              AND EXISTS (
                  SELECT 1 FROM public.providers p
                  WHERE p.id = b.provider_id
                    AND (
                        public.auth_user_owns_provider(p.id)
                        OR EXISTS (
                            SELECT 1 FROM public.provider_staff ps
                            WHERE ps.provider_id = p.id
                              AND public.auth_user_is_staff_row(ps.id)
                              AND ps.is_active = true
                        )
                    )
              )
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.bookings b
            WHERE b.id = booking_notes.booking_id
              AND b.provider_id = booking_notes.provider_id
              AND EXISTS (
                  SELECT 1 FROM public.providers p
                  WHERE p.id = b.provider_id
                    AND (
                        public.auth_user_owns_provider(p.id)
                        OR EXISTS (
                            SELECT 1 FROM public.provider_staff ps
                            WHERE ps.provider_id = p.id
                              AND public.auth_user_is_staff_row(ps.id)
                              AND ps.is_active = true
                        )
                    )
              )
        )
    );

DROP POLICY IF EXISTS "Providers manage own calendar color schemes" ON public.calendar_color_schemes;
CREATE POLICY "Providers manage own calendar color schemes" ON public.calendar_color_schemes
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = calendar_color_schemes.provider_id
              AND (
                  public.auth_user_owns_provider(p.id)
                  OR EXISTS (
                      SELECT 1 FROM public.provider_staff ps
                      WHERE ps.provider_id = p.id
                        AND public.auth_user_is_staff_row(ps.id)
                        AND ps.is_active = true
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Providers manage own calendar links" ON public.calendar_links;
CREATE POLICY "Providers manage own calendar links" ON public.calendar_links
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = calendar_links.provider_id
              AND (
                  public.auth_user_owns_provider(p.id)
                  OR EXISTS (
                      SELECT 1 FROM public.provider_staff ps
                      WHERE ps.provider_id = p.id
                        AND public.auth_user_is_staff_row(ps.id)
                        AND ps.is_active = true
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Providers manage reschedule requests" ON public.reschedule_requests;
CREATE POLICY "Providers manage reschedule requests" ON public.reschedule_requests
FOR ALL
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = reschedule_requests.provider_id
              AND (
                  public.auth_user_owns_provider(p.id)
                  OR EXISTS (
                      SELECT 1 FROM public.provider_staff ps
                      WHERE ps.provider_id = p.id
                        AND public.auth_user_is_staff_row(ps.id)
                        AND ps.is_active = true
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Providers insert booking participants" ON public.booking_participants;
CREATE POLICY "Providers insert booking participants" ON public.booking_participants
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.group_bookings gb
            JOIN public.providers p ON p.id = gb.provider_id
            JOIN public.bookings b ON b.id = booking_participants.booking_id
            WHERE gb.id = booking_participants.group_booking_id
              AND b.provider_id = p.id
              AND (
                  public.auth_user_owns_provider(p.id)
                  OR EXISTS (
                      SELECT 1 FROM public.provider_staff ps
                      WHERE ps.provider_id = p.id
                        AND public.auth_user_is_staff_row(ps.id)
                        AND ps.is_active = true
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Providers delete booking participants" ON public.booking_participants;
CREATE POLICY "Providers delete booking participants" ON public.booking_participants
FOR DELETE
    USING (
        EXISTS (
            SELECT 1
            FROM public.group_bookings gb
            JOIN public.providers p ON p.id = gb.provider_id
            WHERE gb.id = booking_participants.group_booking_id
              AND (
                  public.auth_user_owns_provider(p.id)
                  OR EXISTS (
                      SELECT 1 FROM public.provider_staff ps
                      WHERE ps.provider_id = p.id
                        AND public.auth_user_is_staff_row(ps.id)
                        AND ps.is_active = true
                  )
              )
        )
    );

DROP POLICY IF EXISTS "provider_analytics_daily_read" ON public.provider_analytics_daily;
CREATE POLICY "provider_analytics_daily_read" ON public.provider_analytics_daily
FOR SELECT
  TO authenticated
  USING (
                     
    EXISTS (
      SELECT 1 FROM public.providers p
      WHERE p.id = provider_analytics_daily.provider_id
        AND public.auth_user_owns_provider(p.id)
    )
                     
    OR EXISTS (
      SELECT 1 FROM public.provider_staff ps
      WHERE ps.provider_id = provider_analytics_daily.provider_id
        AND public.auth_user_is_staff_row(ps.id)
    )
                                                 
    OR EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = auth.uid()
        AND u.role IN ('superadmin', 'admin_finance', 'admin_operations')
    )
  );

DROP POLICY IF EXISTS "journal_lines_read" ON public.journal_lines;
CREATE POLICY "journal_lines_read" ON public.journal_lines
FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id = journal_lines.entry_id
        AND (
          EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = auth.uid() AND u.role IN ('superadmin', 'admin_finance', 'admin_operations')
          )
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = je.provider_id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "booking_holds_select_owner_or_provider" ON public.booking_holds;
CREATE POLICY "booking_holds_select_owner_or_provider" ON public.booking_holds
FOR SELECT
  USING (
                                                 
    auth.role() = 'service_role'
                                                                  
    OR created_by_user_id = auth.uid()
                                                              
    OR EXISTS (
      SELECT 1
        FROM public.providers p
       WHERE p.id = booking_holds.provider_id
         AND (
           public.auth_user_owns_provider(p.id)
           OR EXISTS (
             SELECT 1
               FROM public.provider_staff ps
              WHERE ps.provider_id = p.id
                AND public.auth_user_is_staff_row(ps.id)
                AND ps.is_active = true
           )
         )
    )
                            
    OR EXISTS (
      SELECT 1
        FROM public.users u
       WHERE u.id = auth.uid()
         AND u.role = 'superadmin'
    )
  );

DROP POLICY IF EXISTS "booking_holds_update_owner_or_provider" ON public.booking_holds;
CREATE POLICY "booking_holds_update_owner_or_provider" ON public.booking_holds
FOR UPDATE
  USING (
    auth.role() = 'service_role'
    OR created_by_user_id = auth.uid()
    OR EXISTS (
      SELECT 1
        FROM public.providers p
       WHERE p.id = booking_holds.provider_id
         AND (
           public.auth_user_owns_provider(p.id)
           OR EXISTS (
             SELECT 1
               FROM public.provider_staff ps
              WHERE ps.provider_id = p.id
                AND public.auth_user_is_staff_row(ps.id)
                AND ps.is_active = true
           )
         )
    )
    OR EXISTS (
      SELECT 1
        FROM public.users u
       WHERE u.id = auth.uid()
         AND u.role = 'superadmin'
    )
  )
  WITH CHECK (
    auth.role() = 'service_role'
    OR created_by_user_id = auth.uid()
    OR EXISTS (
      SELECT 1
        FROM public.providers p
       WHERE p.id = booking_holds.provider_id
         AND (
           public.auth_user_owns_provider(p.id)
           OR EXISTS (
             SELECT 1
               FROM public.provider_staff ps
              WHERE ps.provider_id = p.id
                AND public.auth_user_is_staff_row(ps.id)
                AND ps.is_active = true
           )
         )
    )
    OR EXISTS (
      SELECT 1
        FROM public.users u
       WHERE u.id = auth.uid()
         AND u.role = 'superadmin'
    )
  );

DROP POLICY IF EXISTS "Providers can delete own route segments" ON public.route_segments;
CREATE POLICY "Providers can delete own route segments" ON public.route_segments
FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM travel_routes
      JOIN providers ON providers.id = travel_routes.provider_id
      WHERE travel_routes.id = route_segments.route_id
      AND (
        public.auth_user_owns_provider(providers.id)
        OR EXISTS (
          SELECT 1 FROM provider_staff
          WHERE provider_staff.provider_id = providers.id
          AND public.auth_user_is_staff_row(provider_staff.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS "Providers insert walk_in product_orders" ON public.product_orders;
CREATE POLICY "Providers insert walk_in product_orders" ON public.product_orders
FOR INSERT
  TO authenticated
  WITH CHECK (
    order_source = 'walk_in'
    AND provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff
      WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
    )
    AND (
      customer_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.provider_clients pc
        WHERE pc.provider_id = product_orders.provider_id
          AND pc.customer_id = product_orders.customer_id
      )
    )
  );

DROP POLICY IF EXISTS "Providers insert product_order_items for own orders" ON public.product_order_items;
CREATE POLICY "Providers insert product_order_items for own orders" ON public.product_order_items
FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.product_orders po
      WHERE po.id = product_order_items.order_id
        AND po.provider_id IN (
          SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
          UNION
          SELECT provider_id FROM public.provider_staff
          WHERE public.auth_user_is_staff_row(provider_staff.id) AND is_active = true
        )
    )
  );

DROP POLICY IF EXISTS "Provider team can view provider settings" ON public.provider_settings;
CREATE POLICY "Provider team can view provider settings" ON public.provider_settings
FOR SELECT
      TO authenticated
      USING (
        EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = provider_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.provider_staff ps
          WHERE ps.provider_id = provider_settings.provider_id
            AND public.auth_user_is_staff_row(ps.id)
            AND ps.is_active = true
        )
      );

DROP POLICY IF EXISTS "Provider team can insert provider settings" ON public.provider_settings;
CREATE POLICY "Provider team can insert provider settings" ON public.provider_settings
FOR INSERT
      TO authenticated
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = provider_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.provider_staff ps
          WHERE ps.provider_id = provider_settings.provider_id
            AND public.auth_user_is_staff_row(ps.id)
            AND ps.is_active = true
        )
      );

DROP POLICY IF EXISTS "Provider team can update provider settings" ON public.provider_settings;
CREATE POLICY "Provider team can update provider settings" ON public.provider_settings
FOR UPDATE
      TO authenticated
      USING (
        EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = provider_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.provider_staff ps
          WHERE ps.provider_id = provider_settings.provider_id
            AND public.auth_user_is_staff_row(ps.id)
            AND ps.is_active = true
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = provider_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.provider_staff ps
          WHERE ps.provider_id = provider_settings.provider_id
            AND public.auth_user_is_staff_row(ps.id)
            AND ps.is_active = true
        )
      );

DROP POLICY IF EXISTS "Provider owners can delete provider settings" ON public.provider_settings;
CREATE POLICY "Provider owners can delete provider settings" ON public.provider_settings
FOR DELETE
      TO authenticated
      USING (
        EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = provider_settings.provider_id
            AND public.auth_user_owns_provider(p.id)
        )
      );

DROP POLICY IF EXISTS "Providers see their own Yoco OAuth tokens" ON public.provider_yoco_oauth_tokens;
CREATE POLICY "Providers see their own Yoco OAuth tokens" ON public.provider_yoco_oauth_tokens
FOR SELECT
    USING (
        provider_id IN (
            SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    );

DROP POLICY IF EXISTS "Providers can view own Paystack virtual terminals" ON public.provider_paystack_virtual_terminals;
CREATE POLICY "Providers can view own Paystack virtual terminals" ON public.provider_paystack_virtual_terminals
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = provider_paystack_virtual_terminals.provider_id
              AND (
                public.auth_user_owns_provider(p.id)
                OR EXISTS (
                    SELECT 1 FROM public.provider_staff ps
                    WHERE ps.provider_id = p.id
                      AND public.auth_user_is_staff_row(ps.id)
                      AND ps.is_active = true
                )
              )
        )
    );

DROP POLICY IF EXISTS "Providers can view own Paystack terminal payments" ON public.provider_paystack_terminal_payments;
CREATE POLICY "Providers can view own Paystack terminal payments" ON public.provider_paystack_terminal_payments
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = provider_paystack_terminal_payments.provider_id
              AND (
                public.auth_user_owns_provider(p.id)
                OR EXISTS (
                    SELECT 1 FROM public.provider_staff ps
                    WHERE ps.provider_id = p.id
                      AND public.auth_user_is_staff_row(ps.id)
                      AND ps.is_active = true
                )
              )
        )
    );

DROP POLICY IF EXISTS "Providers can view own terminal payment allocations" ON public.provider_terminal_payment_allocations;
CREATE POLICY "Providers can view own terminal payment allocations" ON public.provider_terminal_payment_allocations
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = provider_terminal_payment_allocations.provider_id
              AND (
                public.auth_user_owns_provider(p.id)
                OR EXISTS (
                    SELECT 1 FROM public.provider_staff ps
                    WHERE ps.provider_id = p.id
                      AND public.auth_user_is_staff_row(ps.id)
                      AND ps.is_active = true
                )
              )
        )
    );

DROP POLICY IF EXISTS "Providers can view own Paystack terminal setup requests" ON public.provider_paystack_virtual_terminal_setup_requests;
CREATE POLICY "Providers can view own Paystack terminal setup requests" ON public.provider_paystack_virtual_terminal_setup_requests
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.providers p
            WHERE p.id = provider_paystack_virtual_terminal_setup_requests.provider_id
              AND (
                public.auth_user_owns_provider(p.id)
                OR EXISTS (
                    SELECT 1 FROM public.provider_staff ps
                    WHERE ps.provider_id = p.id
                      AND public.auth_user_is_staff_row(ps.id)
                      AND ps.is_active = true
                )
              )
        )
    );

DROP POLICY IF EXISTS "Providers manage own stock movements" ON public.stock_movements;
CREATE POLICY "Providers manage own stock movements" ON public.stock_movements
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.providers p
      WHERE p.id = stock_movements.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.providers p
      WHERE p.id = stock_movements.provider_id
      AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "Users can view own verification sessions" ON public.identity_verification_sessions;
CREATE POLICY "Users can view own verification sessions" ON public.identity_verification_sessions
FOR SELECT
  USING (
    auth.uid() = user_id
    OR EXISTS (
      SELECT 1 FROM providers p
      WHERE p.id = identity_verification_sessions.provider_id
        AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "Users can view own verification events" ON public.identity_verification_events;
CREATE POLICY "Users can view own verification events" ON public.identity_verification_events
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM identity_verification_sessions s
      WHERE s.id = identity_verification_events.session_id
        AND (
          s.user_id = auth.uid()
          OR EXISTS (
            SELECT 1 FROM providers p
            WHERE p.id = s.provider_id AND public.auth_user_owns_provider(p.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "pptp_provider_select" ON public.provider_payment_terminal_profile;
CREATE POLICY "pptp_provider_select" ON public.provider_payment_terminal_profile
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "pptp_provider_insert" ON public.provider_payment_terminal_profile;
CREATE POLICY "pptp_provider_insert" ON public.provider_payment_terminal_profile
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "pptp_provider_update" ON public.provider_payment_terminal_profile;
CREATE POLICY "pptp_provider_update" ON public.provider_payment_terminal_profile
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "terminal_orders_provider_select" ON public.terminal_orders;
CREATE POLICY "terminal_orders_provider_select" ON public.terminal_orders
FOR SELECT USING (
    provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "terminal_assets_provider_select" ON public.terminal_assets;
CREATE POLICY "terminal_assets_provider_select" ON public.terminal_assets
FOR SELECT USING (
    provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "pti_provider_select" ON public.provider_terminal_integrations;
CREATE POLICY "pti_provider_select" ON public.provider_terminal_integrations
FOR SELECT
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "pti_provider_insert" ON public.provider_terminal_integrations;
CREATE POLICY "pti_provider_insert" ON public.provider_terminal_integrations
FOR INSERT
  WITH CHECK (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "pti_provider_update" ON public.provider_terminal_integrations;
CREATE POLICY "pti_provider_update" ON public.provider_terminal_integrations
FOR UPDATE
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "pti_provider_delete" ON public.provider_terminal_integrations;
CREATE POLICY "pti_provider_delete" ON public.provider_terminal_integrations
FOR DELETE
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "ptd_provider_select" ON public.provider_terminal_devices;
CREATE POLICY "ptd_provider_select" ON public.provider_terminal_devices
FOR SELECT
  USING (provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)));

DROP POLICY IF EXISTS "ptd_provider_insert" ON public.provider_terminal_devices;
CREATE POLICY "ptd_provider_insert" ON public.provider_terminal_devices
FOR INSERT
  WITH CHECK (provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)));

DROP POLICY IF EXISTS "ptd_provider_update" ON public.provider_terminal_devices;
CREATE POLICY "ptd_provider_update" ON public.provider_terminal_devices
FOR UPDATE
  USING (provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)));

DROP POLICY IF EXISTS "ptd_provider_delete" ON public.provider_terminal_devices;
CREATE POLICY "ptd_provider_delete" ON public.provider_terminal_devices
FOR DELETE
  USING (provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)));

DROP POLICY IF EXISTS "provider_yoco_refunds_provider_read" ON public.provider_yoco_refunds;
CREATE POLICY "provider_yoco_refunds_provider_read" ON public.provider_yoco_refunds
FOR SELECT
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "journal_entries_read" ON public.journal_entries;
CREATE POLICY "journal_entries_read" ON public.journal_entries
FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = auth.uid() AND u.role = 'superadmin'
    )
    OR (
      journal_entries.tenant_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.user_tenant_roles utr
        WHERE utr.user_id = auth.uid()
          AND utr.is_active
          AND utr.tenant_id = journal_entries.tenant_id
          AND EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = auth.uid()
              AND u.role IN ('admin_finance', 'admin_operations')
          )
      )
    )
    OR EXISTS (
      SELECT 1 FROM public.provider_staff ps
      WHERE ps.provider_id = journal_entries.provider_id AND public.auth_user_is_staff_row(ps.id)
    )
  );

DROP POLICY IF EXISTS "paycloud_terminals_provider_select" ON public.paycloud_terminals;
CREATE POLICY "paycloud_terminals_provider_select" ON public.paycloud_terminals
FOR SELECT
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "paycloud_terminals_provider_insert" ON public.paycloud_terminals;
CREATE POLICY "paycloud_terminals_provider_insert" ON public.paycloud_terminals
FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.providers p
      WHERE p.id = paycloud_terminals.provider_id
        AND p.tenant_id = paycloud_terminals.tenant_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "paycloud_terminals_provider_update" ON public.paycloud_terminals;
CREATE POLICY "paycloud_terminals_provider_update" ON public.paycloud_terminals
FOR UPDATE
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.providers p
      WHERE p.id = paycloud_terminals.provider_id
        AND p.tenant_id = paycloud_terminals.tenant_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "paycloud_settings_provider_select" ON public.provider_paycloud_settings;
CREATE POLICY "paycloud_settings_provider_select" ON public.provider_paycloud_settings
FOR SELECT
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "paycloud_settings_provider_insert" ON public.provider_paycloud_settings;
CREATE POLICY "paycloud_settings_provider_insert" ON public.provider_paycloud_settings
FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.providers p
      WHERE p.id = provider_paycloud_settings.provider_id
        AND p.tenant_id = provider_paycloud_settings.tenant_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "paycloud_settings_provider_update" ON public.provider_paycloud_settings;
CREATE POLICY "paycloud_settings_provider_update" ON public.provider_paycloud_settings
FOR UPDATE
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.providers p
      WHERE p.id = provider_paycloud_settings.provider_id
        AND p.tenant_id = provider_paycloud_settings.tenant_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "paycloud_merchants_provider_select" ON public.paycloud_merchants;
CREATE POLICY "paycloud_merchants_provider_select" ON public.paycloud_merchants
FOR SELECT
  TO authenticated
  USING (
    id IN (
      SELECT DISTINCT pt.paycloud_merchant_id
      FROM public.paycloud_terminals pt
      WHERE pt.paycloud_merchant_id IS NOT NULL
        AND pt.provider_id IN (
          SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
          UNION
          SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
        )
    )
  );

DROP POLICY IF EXISTS "staff_invitations_self_read" ON public.staff_invitations;
CREATE POLICY "staff_invitations_self_read" ON public.staff_invitations
FOR SELECT
  USING (
    staff_id IN (SELECT id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id))
  );

DROP POLICY IF EXISTS "staff_earnings_lines_self_read" ON public.staff_earnings_lines;
CREATE POLICY "staff_earnings_lines_self_read" ON public.staff_earnings_lines
FOR SELECT USING (
    staff_id IN (
      SELECT id FROM public.provider_staff
      WHERE public.auth_user_is_staff_row(provider_staff.id) AND deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "Providers can read own ads_events_daily" ON public.ads_events_daily;
CREATE POLICY "Providers can read own ads_events_daily" ON public.ads_events_daily
FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.providers p
      WHERE p.id = ads_events_daily.provider_id AND public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "paycloud_payments_provider_select" ON public.provider_paycloud_payments;
CREATE POLICY "paycloud_payments_provider_select" ON public.provider_paycloud_payments
FOR SELECT
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "paycloud_payments_provider_insert" ON public.provider_paycloud_payments;
CREATE POLICY "paycloud_payments_provider_insert" ON public.provider_paycloud_payments
FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.providers p
      WHERE p.id = provider_paycloud_payments.provider_id
        AND p.tenant_id = provider_paycloud_payments.tenant_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "Providers can view own booking payments" ON public.booking_payments;
CREATE POLICY "Providers can view own booking payments" ON public.booking_payments
FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.bookings b
      JOIN public.providers p ON p.id = b.provider_id
      WHERE b.id = booking_payments.booking_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "Providers can view own invoices" ON public.provider_invoices;
CREATE POLICY "Providers can view own invoices" ON public.provider_invoices
FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.providers p
      WHERE p.id = provider_invoices.provider_id
        AND (
          public.auth_user_owns_provider(p.id)
          OR EXISTS (
            SELECT 1 FROM public.provider_staff ps
            WHERE ps.provider_id = p.id AND public.auth_user_is_staff_row(ps.id)
          )
        )
    )
  );

DROP POLICY IF EXISTS "payment_disputes_provider_select" ON public.payment_disputes;
CREATE POLICY "payment_disputes_provider_select" ON public.payment_disputes
FOR SELECT
  TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view sale payments for their sales" ON public.sale_payments;
CREATE POLICY "Providers can view sale payments for their sales" ON public.sale_payments
FOR SELECT
      USING (
        sale_id IN (
          SELECT id FROM public.sales WHERE provider_id IN (
            SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
          )
        )
      );

DROP POLICY IF EXISTS "Providers can create sale payments for their sales" ON public.sale_payments;
CREATE POLICY "Providers can create sale payments for their sales" ON public.sale_payments
FOR INSERT
      WITH CHECK (
        sale_id IN (
          SELECT id FROM public.sales WHERE provider_id IN (
            SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
          )
        )
      );

DROP POLICY IF EXISTS "Providers can update sale payments for their sales" ON public.sale_payments;
CREATE POLICY "Providers can update sale payments for their sales" ON public.sale_payments
FOR UPDATE
      USING (
        sale_id IN (
          SELECT id FROM public.sales WHERE provider_id IN (
            SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
          )
        )
      );

DROP POLICY IF EXISTS "Providers can delete sale payments for their sales" ON public.sale_payments;
CREATE POLICY "Providers can delete sale payments for their sales" ON public.sale_payments
FOR DELETE
      USING (
        sale_id IN (
          SELECT id FROM public.sales WHERE provider_id IN (
            SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
            UNION
            SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
          )
        )
      );

DROP POLICY IF EXISTS "provider_card_machine_defaults_select" ON public.provider_card_machine_defaults;
CREATE POLICY "provider_card_machine_defaults_select" ON public.provider_card_machine_defaults
FOR SELECT TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
      UNION
      SELECT provider_id FROM public.provider_staff WHERE public.auth_user_is_staff_row(provider_staff.id)
    )
  );

DROP POLICY IF EXISTS "provider_card_machine_defaults_write" ON public.provider_card_machine_defaults;
CREATE POLICY "provider_card_machine_defaults_write" ON public.provider_card_machine_defaults
FOR ALL TO authenticated
  USING (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  )
  WITH CHECK (
    provider_id IN (
      SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id)
    )
  );

DROP POLICY IF EXISTS "Providers can view own clients" ON public.provider_clients;
CREATE POLICY "Providers can view own clients" ON public.provider_clients
FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_clients.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
        OR EXISTS (
            SELECT 1 FROM provider_staff
            WHERE provider_staff.provider_id = provider_clients.provider_id
            AND public.auth_user_is_staff_row(provider_staff.id)
            AND provider_staff.is_active = true
        )
    );

DROP POLICY IF EXISTS "Providers can create own clients" ON public.provider_clients;
CREATE POLICY "Providers can create own clients" ON public.provider_clients
FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_clients.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
        OR EXISTS (
            SELECT 1 FROM provider_staff
            WHERE provider_staff.provider_id = provider_clients.provider_id
            AND public.auth_user_is_staff_row(provider_staff.id)
            AND provider_staff.is_active = true
            AND provider_staff.role IN ('owner', 'manager')
        )
    );

DROP POLICY IF EXISTS "Providers can update own clients" ON public.provider_clients;
CREATE POLICY "Providers can update own clients" ON public.provider_clients
FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_clients.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
        OR EXISTS (
            SELECT 1 FROM provider_staff
            WHERE provider_staff.provider_id = provider_clients.provider_id
            AND public.auth_user_is_staff_row(provider_staff.id)
            AND provider_staff.is_active = true
            AND provider_staff.role IN ('owner', 'manager')
        )
    );

DROP POLICY IF EXISTS "Providers can delete own clients" ON public.provider_clients;
CREATE POLICY "Providers can delete own clients" ON public.provider_clients
FOR DELETE
    USING (
        EXISTS (
            SELECT 1 FROM providers
            WHERE providers.id = provider_clients.provider_id
            AND public.auth_user_owns_provider(providers.id)
        )
        OR EXISTS (
            SELECT 1 FROM provider_staff
            WHERE provider_staff.provider_id = provider_clients.provider_id
            AND public.auth_user_is_staff_row(provider_staff.id)
            AND provider_staff.is_active = true
            AND provider_staff.role IN ('owner', 'manager')
        )
    );

DROP POLICY IF EXISTS "Providers can manage own product variants" ON public.product_variants;
CREATE POLICY "Providers can manage own product variants" ON public.product_variants
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM products p
      JOIN providers pr ON pr.id = p.provider_id
      WHERE p.id = product_variants.product_id
        AND public.auth_user_owns_provider(pr.id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM products p
      JOIN providers pr ON pr.id = p.provider_id
      WHERE p.id = product_variants.product_id
        AND public.auth_user_owns_provider(pr.id)
    )
  );

DROP POLICY IF EXISTS "Providers can manage own product_suppliers" ON public.product_suppliers;
CREATE POLICY "Providers can manage own product_suppliers" ON public.product_suppliers
FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = product_suppliers.provider_id
      AND (public.auth_user_owns_provider(providers.id) OR
           EXISTS (
             SELECT 1 FROM provider_staff
             WHERE provider_staff.provider_id = providers.id
             AND public.auth_user_is_staff_row(provider_staff.id)
           ))
    )
  );

DROP POLICY IF EXISTS "pay_runs_owner_read" ON public.provider_pay_runs;
CREATE POLICY "pay_runs_owner_read" ON public.provider_pay_runs
FOR SELECT TO authenticated
  USING (
    provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "pay_runs_own_line_read" ON public.provider_pay_runs;
CREATE POLICY "pay_runs_own_line_read" ON public.provider_pay_runs
FOR SELECT TO authenticated
  USING (
    id IN (
      SELECT pri.pay_run_id
      FROM public.provider_pay_run_items pri
      JOIN public.provider_staff ps ON ps.id = pri.staff_id
      WHERE public.auth_user_is_staff_row(ps.id)
        AND ps.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "staff_pay_plans_owner_all" ON public.staff_pay_plans;
CREATE POLICY "staff_pay_plans_owner_all" ON public.staff_pay_plans
FOR ALL TO authenticated
  USING (
    provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
  )
  WITH CHECK (
    provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
  );

DROP POLICY IF EXISTS "staff_pay_plans_self_read" ON public.staff_pay_plans;
CREATE POLICY "staff_pay_plans_self_read" ON public.staff_pay_plans
FOR SELECT TO authenticated
  USING (
    staff_id IN (
      SELECT id FROM public.provider_staff
      WHERE public.auth_user_is_staff_row(provider_staff.id) AND deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "staff_rate_overrides_owner_all" ON public.staff_service_rate_overrides;
CREATE POLICY "staff_rate_overrides_owner_all" ON public.staff_service_rate_overrides
FOR ALL TO authenticated
  USING (
    staff_id IN (
      SELECT ps.id
      FROM public.provider_staff ps
      JOIN public.providers p ON p.id = ps.provider_id
      WHERE public.auth_user_owns_provider(p.id)
    )
  )
  WITH CHECK (
    staff_id IN (
      SELECT ps.id
      FROM public.provider_staff ps
      JOIN public.providers p ON p.id = ps.provider_id
      WHERE public.auth_user_owns_provider(p.id)
    )
  );

DROP POLICY IF EXISTS "staff_rate_overrides_self_read" ON public.staff_service_rate_overrides;
CREATE POLICY "staff_rate_overrides_self_read" ON public.staff_service_rate_overrides
FOR SELECT TO authenticated
  USING (
    staff_id IN (
      SELECT id FROM public.provider_staff
      WHERE public.auth_user_is_staff_row(provider_staff.id) AND deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "pay_run_item_lines_owner_read" ON public.provider_pay_run_item_lines;
CREATE POLICY "pay_run_item_lines_owner_read" ON public.provider_pay_run_item_lines
FOR SELECT TO authenticated
  USING (
    pay_run_item_id IN (
      SELECT pri.id
      FROM public.provider_pay_run_items pri
      JOIN public.provider_pay_runs pr ON pr.id = pri.pay_run_id
      WHERE pr.provider_id IN (SELECT id FROM public.providers WHERE public.auth_user_owns_provider(providers.id))
    )
  );

DROP POLICY IF EXISTS "pay_run_item_lines_self_read" ON public.provider_pay_run_item_lines;
CREATE POLICY "pay_run_item_lines_self_read" ON public.provider_pay_run_item_lines
FOR SELECT TO authenticated
  USING (
    pay_run_item_id IN (
      SELECT pri.id
      FROM public.provider_pay_run_items pri
      JOIN public.provider_staff ps ON ps.id = pri.staff_id
      WHERE public.auth_user_is_staff_row(ps.id) AND ps.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "rebook_offers_provider_read" ON public.rebook_offers;
CREATE POLICY "rebook_offers_provider_read" ON public.rebook_offers
FOR SELECT
  USING (
    provider_id IN (
      SELECT ps.provider_id FROM public.provider_staff ps WHERE public.auth_user_is_staff_row(ps.id)
    )
    OR provider_id IN (SELECT p.id FROM public.providers p WHERE public.auth_user_owns_provider(p.id))
  );

-- 10137 limited these owner policies to signed-in roles. DROP/CREATE above
-- would otherwise publish them to anon again. The predicates are false for
-- anon either way; keeping the role list matches the live policy.
ALTER POLICY "Providers can view own profile" ON public.providers TO authenticated, service_role;
ALTER POLICY "Providers can update own profile" ON public.providers TO authenticated, service_role;
ALTER POLICY "Staff can view own profile" ON public.provider_staff TO authenticated, service_role;

-- Production still has these policies. Staging does not. They compared the
-- private owner column, which the signed-in role can no longer select.
DO $$
BEGIN
  IF to_regclass('public.custom_field_values') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Provider can manage custom values for own bookings" ON public.custom_field_values';
    EXECUTE $pol$
      CREATE POLICY "Provider can manage custom values for own bookings" ON public.custom_field_values
      FOR ALL
      USING (
        entity_type::text = 'booking'
        AND entity_id IN (
          SELECT bookings.id FROM bookings
          WHERE bookings.provider_id IN (
            SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
          )
        )
      )
      WITH CHECK (
        entity_type::text = 'booking'
        AND entity_id IN (
          SELECT bookings.id FROM bookings
          WHERE bookings.provider_id IN (
            SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
          )
        )
      )
    $pol$;
    EXECUTE 'DROP POLICY IF EXISTS "Provider can manage custom values for own offerings (service)" ON public.custom_field_values';
    EXECUTE $pol$
      CREATE POLICY "Provider can manage custom values for own offerings (service)" ON public.custom_field_values
      FOR ALL
      USING (
        entity_type::text = 'service'
        AND entity_id IN (
          SELECT offerings.id FROM offerings
          WHERE offerings.provider_id IN (
            SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
          )
        )
      )
      WITH CHECK (
        entity_type::text = 'service'
        AND entity_id IN (
          SELECT offerings.id FROM offerings
          WHERE offerings.provider_id IN (
            SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
          )
        )
      )
    $pol$;
    EXECUTE 'DROP POLICY IF EXISTS "Provider can manage own provider custom values" ON public.custom_field_values';
    EXECUTE $pol$
      CREATE POLICY "Provider can manage own provider custom values" ON public.custom_field_values
      FOR ALL
      USING (
        entity_type::text = 'provider'
        AND entity_id IN (
          SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
        )
      )
      WITH CHECK (
        entity_type::text = 'provider'
        AND entity_id IN (
          SELECT providers.id FROM providers WHERE public.auth_user_owns_provider(providers.id)
        )
      )
    $pol$;
  END IF;

  IF to_regclass('public.on_demand_requests') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Providers can update own provider requested row for accept/decl" ON public.on_demand_requests';
    EXECUTE $pol$
      CREATE POLICY "Providers can update own provider requested row for accept/decl" ON public.on_demand_requests
      FOR UPDATE
      USING (
        (
          public.auth_user_owns_provider(provider_id)
          OR provider_id IN (
            SELECT ps.provider_id
            FROM provider_staff ps
            WHERE public.auth_user_is_staff_row(ps.id)
              AND ps.is_active = true
          )
        )
        AND status = 'requested'
        AND (expires_at IS NULL OR expires_at > now())
      )
      WITH CHECK (
        public.auth_user_owns_provider(provider_id)
        OR provider_id IN (
          SELECT ps.provider_id
          FROM provider_staff ps
          WHERE public.auth_user_is_staff_row(ps.id)
            AND ps.is_active = true
        )
      )
    $pol$;
  END IF;
END $$;

-- Refuse to finish if any policy still makes the invoker read the revoked columns.
-- A user's own user_id on other tables (sessions, events) is allowed.
DO $$
DECLARE
  r record;
  expr text;
BEGIN
  FOR r IN
    SELECT c.relname AS table_name,
           pol.polname AS policy_name,
           pg_get_expr(pol.polqual, pol.polrelid) AS qual,
           pg_get_expr(pol.polwithcheck, pol.polrelid) AS with_check
    FROM pg_policy pol
    JOIN pg_class c ON c.oid = pol.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'storage')
  LOOP
    expr := coalesce(r.qual, '') || ' ' || coalesce(r.with_check, '');
    IF expr ~* 'providers\.user_id|provider_staff\.user_id|\mps\d*\.user_id|\mpr\.user_id|\mprov\.user_id|\mp\.user_id'
       OR expr ~* 'from\s+(public\.)?providers\s+where\s+user_id|from\s+(public\.)?provider_staff\s+where\s+user_id'
       OR (
         r.table_name IN ('providers', 'provider_staff')
         AND expr ~* '\muser_id\M'
       )
    THEN
      RAISE EXCEPTION 'policy %.% still reads a private owner column', r.table_name, r.policy_name;
    END IF;
  END LOOP;
END $$;
