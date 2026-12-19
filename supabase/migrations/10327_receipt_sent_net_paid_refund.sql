-- Receipt email: show refund and net paid, and link to the receipt page.
-- pricing_breakdown_html already carries these rows from application code;
-- this keeps the polished template in sync when a refund exists.

UPDATE public.notification_templates
SET
  email_body = REPLACE(
    email_body,
    '{{pricing_breakdown_html}}',
    '{{pricing_breakdown_html}}<p style="margin:16px 0 0;color:#475569;font-size:14px;"><a href="{{receipt_url}}" style="color:#9d174d;font-weight:600;">View receipt</a></p>'
  ),
  variables = (
    SELECT ARRAY(
      SELECT DISTINCT unnest(
        COALESCE(variables, ARRAY[]::TEXT[])
        || ARRAY[
          'pricing_breakdown_html',
          'total_refunded',
          'net_paid',
          'receipt_url'
        ]::TEXT[]
      )
    )
  ),
  updated_at = NOW()
WHERE key = 'receipt_sent'
  AND email_body LIKE '%{{pricing_breakdown_html}}%'
  AND email_body NOT LIKE '%{{receipt_url}}%';
