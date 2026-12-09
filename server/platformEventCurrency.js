// Financial notifications must retain an explicit source currency.
// Workspace defaults apply to new settings, never to historical money.
export const EVENT_CURRENCY_REVIEW_REQUIRED = 'Currency not verified at event creation; manual review required.';
export function financialEventReview(type,payload) {
  if (!['payment.recorded','job.paid'].includes(type)) return null;
  return typeof payload?.currency==='string' && ['XCD','USD'].includes(payload.currency)
    ? null : EVENT_CURRENCY_REVIEW_REQUIRED;
}
