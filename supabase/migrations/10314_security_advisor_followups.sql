-- Follow-ups to 10313.
--
-- /api/provider/iap/verify resolves StoreKit products with the signed-in
-- provider's client, so authenticated users need to read the active catalogue.
DROP POLICY IF EXISTS "Authenticated can read active apple iap products" ON public.apple_iap_products;
CREATE POLICY "Authenticated can read active apple iap products"
  ON public.apple_iap_products
  FOR SELECT
  TO authenticated
  USING (is_active = true);

-- staff_has_manage_team is not executable by anon, and these policies applied to
-- every role. Any anon query that reached provider_staff (for example the
-- explore_posts owner policy) failed with "permission denied for function".
-- Anonymous visitors never manage staff.
ALTER POLICY "Managers with manage_team can manage staff"
  ON public.provider_staff
  TO authenticated;

ALTER POLICY staff_invitations_manage
  ON public.staff_invitations
  TO authenticated;
