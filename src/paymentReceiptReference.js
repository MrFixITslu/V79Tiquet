// The persisted payment identifier is the canonical receipt identity.
// Do not truncate it, regenerate it on refresh, or use it as bank evidence.
export function paymentReceiptReference(id) {
  return typeof id === "string" && id.length > 0 ? "PAY-" + id : "";
}
