import {createHash,createHmac} from 'node:crypto';
export async function verifyCommercialCommitment(product,input,{baseUrl=process.env.V79_HUB_INTERNAL_URL,secret=product==='tiquet'?process.env.V79_TIQUET_LAUNCH_SECRET:process.env.V79_FFPRO_LAUNCH_SECRET,transport=fetch}={}){
 if(!['tiquet','ffpro'].includes(product)||typeof secret!=='string'||secret.length<32||!baseUrl)return false;
 try{
  const url=new URL('/api/platform/commercial-commitment/verify',baseUrl);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return false;
  const body=JSON.stringify(input),timestamp=String(Date.now());
  const signature=createHmac('sha256',secret).update(['POST',url.pathname,timestamp,createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
  const r=await transport(url,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(3500),headers:{'content-type':'application/json','x-v79-service-id':'v79-'+product,'x-v79-timestamp':timestamp,'x-v79-signature':signature}});
  if(!r.ok)return false;
  const receipt=await r.json();
  return receipt.allowed===true&&['commitmentId','commitmentDigest','eventId','providerOrganizationId','customerOrganizationId'].every(k=>receipt[k]===input[k]);
 }catch{return false;}
}
