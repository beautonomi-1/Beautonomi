-- Point additional_charge_requested notifications at the dedicated pay-additional screen.

UPDATE public.notification_templates
SET
  url = '/account-settings/bookings/{{booking_id}}/pay-additional/{{charge_id}}',
  variables = ARRAY[
    'charge_amount',
    'charge_description',
    'remaining_balance',
    'booking_number',
    'booking_id',
    'charge_id'
  ]::TEXT[],
  description =
    'Sent when a provider creates an additional charge; customer pays on the pay-additional screen (in-app / web).'
WHERE key = 'additional_charge_requested';