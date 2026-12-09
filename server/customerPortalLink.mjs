// This helper never creates or extends a bearer invitation.
export function existingCustomerPortalPath(job,now=Date.now()){
  if(!job||job.status==="cancelled"||job.secureTokenRevokedAt)return null;
  const token=job.secureToken,expiry=Date.parse(job.secureTokenExpires||"");
  if(typeof token!=="string"||!/^[A-Za-z0-9_-]{32,180}$/.test(token)||!Number.isFinite(expiry)||expiry<=now)return null;
  return {path:"/portal/"+encodeURIComponent(token)};
}
