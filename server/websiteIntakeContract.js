// Shared secret authentication is still mandatory. This validates the caller's declared
// approved-conversion envelope, not an independent attestation of approval.
export function isApprovedWebsiteConversion(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (body.source !== "website-crm-approved") return false;
  return typeof body.eventId === "string" &&
    /^v79-crm-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.eventId);
}


export function isVersionedApprovedConversion(body) {
  const bounded=(v,n)=>typeof v==="string"&&v.trim().length>0&&v.length<=n;
  return isApprovedWebsiteConversion(body)&&([2,3].includes(body.version))&&bounded(body.crmClientId,180)&&
    bounded(body.organizationId,180)&&bounded(body.approvedBy,180)&&bounded(body.acceptanceReference,500)&&
    bounded(body.approvedAt,40)&&Number.isFinite(Date.parse(body.approvedAt))&&Date.parse(body.approvedAt)<=Date.now()+60000&&
    Number.isSafeInteger(body.contractValueMinor)&&body.contractValueMinor>=0&&body.currency==="XCD"&&
    typeof body.billingEmail==="string"&&body.billingEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.billingEmail)&&
    (body.version===2?body.commitmentId===undefined&&body.commitmentDigest===undefined&&body.customerOrganizationId===undefined:
      typeof body.commitmentId==="string"&&body.eventId==="v79-crm-"+body.commitmentId&&/^[a-f0-9-]{36}$/i.test(body.commitmentId)&&
      /^[a-f0-9]{64}$/.test(body.commitmentDigest||"")&&bounded(body.customerOrganizationId,180)&&body.customerOrganizationId!==body.organizationId&&
      bounded(body.proposalId,180)&&body.acceptanceReference.startsWith("hub-portal:"));
}
