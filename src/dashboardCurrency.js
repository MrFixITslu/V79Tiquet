// Display only. No transaction or workspace settings are changed.
export const XCD_PER_USD = 2.7;
export function dashboardDisplayAmount(value, source, target) {
  if (!Number.isFinite(value) || !['XCD','USD'].includes(source) || !['XCD','USD'].includes(target)) return null;
  return source===target ? value : source==='XCD' ? value/XCD_PER_USD : value*XCD_PER_USD;
}
