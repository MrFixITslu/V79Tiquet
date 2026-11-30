// Only an explicit Hub mapping is eligible; never substitute a local ID.
// Historical events without a creation-time pin require manual review.
export function canonicalEventOrganization(value) {
  return typeof value === "string" && value.length >= 5 && value.length <= 180 &&
    value === value.trim() ? value : null;
}
export function verifiedEventOrganization(pinned, current) {
  const a = canonicalEventOrganization(pinned), b = canonicalEventOrganization(current);
  return a !== null && a === b ? a : null;
}
export const ORGANIZATION_REVIEW_REQUIRED = "Unverified or changed Hub organisation mapping; manual review required";
