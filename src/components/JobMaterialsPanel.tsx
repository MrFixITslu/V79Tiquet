import React,{useEffect,useRef,useState} from 'react';
import {api} from '../api';
type Line={locationId:string;productVariantId:string;quantity:string};
type Catalogue=Line&{name:string;sku:string;locationName:string;available:string};
type Tracking={serial:boolean;lot:boolean};
type AllocationCatalogue={tracking:Tracking;serials:{id:string;serialNumber:string}[];lots:{id:string;lotNumber:string;expiryDate:string|null;available:string}[];partial:boolean};
type Receipt={reservationId:string;remaining:string;quantity:string;action:string;currency:string;costMinor:number|null;tracking?:Tracking};
type State={canManage:boolean;quoteApproved:boolean;status:string;plan:{lines:Line[];reviewedAt:string}|null;operations:{operation_id:string;command:Line&{action:string;reservationId?:string};status:string;receipt:Receipt|null;finance_status:string}[]};
export function JobMaterialsPanel({jobId}:{jobId:string}){
 const [state,setState]=useState<State|null>(null),[catalogue,setCatalogue]=useState<Catalogue[]>([]),[partial,setPartial]=useState(false);
 const [draft,setDraft]=useState<Line[]>([]),[selected,setSelected]=useState(""),[qty,setQty]=useState("");
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[actionQty,setActionQty]=useState<Record<string,string>>({});
 const [options,setOptions]=useState<Record<string,AllocationCatalogue>>({});
 const [serialChoices,setSerialChoices]=useState<Record<string,string[]>>({});
 const [lotChoices,setLotChoices]=useState<Record<string,Record<string,string>>>({});
 const requestRef=useRef<{key:string;id:string}|null>(null);
 const path="/jobs/"+encodeURIComponent(jobId);
 const refresh=async()=>{const r=await api.get<State>(path+"/materials");setState(r);return r;};
 useEffect(()=>{let active=true;setState(null);setDraft([]);setError("");setCatalogue([]);setOptions({});setSerialChoices({});setLotChoices({});requestRef.current=null;
  api.get<State>(path+"/materials").then(r=>{if(active){setState(r);setDraft(r.plan?.lines||[]);}}).catch(e=>{if(active)setError(e instanceof Error?e.message:"Materials unavailable.");});
  return()=>{active=false};
 },[jobId]);
 const run=async(fn:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError("");try{await fn();}catch(e){setError(e instanceof Error?e.message:"Material action unavailable.");}finally{setBusy(false);}};
 const loadCatalogue=()=>run(async()=>{const r=await api.get<{items:Catalogue[];partial:boolean}>("/job-materials/catalogue");setCatalogue(r.items);setPartial(r.partial);});
 const save=(lines:Line[])=>run(async()=>{
  if(!window.confirm(lines.length?"Save these material requirements before quote approval?":"Confirm that this job requires no stock materials?"))return;
  await api.put(path+"/material-plan",{lines});const r=await refresh();setDraft(r.plan?.lines||[]);
 });
 const loadAllocations=(reservationId:string)=>run(async()=>{
  const r=await api.get<AllocationCatalogue>(path+"/material-allocations/"+encodeURIComponent(reservationId));
  setOptions(prev=>({...prev,[reservationId]:r}));setSerialChoices(prev=>({...prev,[reservationId]:[]}));setLotChoices(prev=>({...prev,[reservationId]:{}}));
 });
 const move=(reservationId:string,action:"consume"|"release")=>run(async()=>{
  const quantity=actionQty[reservationId]||"";
  if(!/^\d{1,10}(\.\d{1,4})?$/.test(quantity)||Number(quantity)<=0)throw Error("Enter a valid quantity.");
  if(!window.confirm((action==="consume"?"Record actual material consumption":"Release unused material reservation")+"?"))return;
  const tracking=state?.operations.find(o=>o.receipt?.reservationId===reservationId&&o.command.action==="reserve")?.receipt?.tracking;
  const needsTracking=tracking?.serial||tracking?.lot;
  let allocations:undefined|{serialIds:string[];lots:{lotId:string;quantity:string}[]};
  if(action==="consume"&&needsTracking){
   if(!options[reservationId])throw Error("Load the available serials and lots first.");
   allocations={serialIds:(serialChoices[reservationId]||[]).slice().sort(),
    lots:(Object.entries(lotChoices[reservationId]||{}) as [string,string][]).filter(([,v])=>v!==""&&Number(v)>0).map(([lotId,quantity])=>({lotId,quantity})).sort((a,b)=>a.lotId.localeCompare(b.lotId))};
   if(tracking?.serial&&allocations.serialIds.length!==Number(quantity))throw Error("Select one distinct serial per unit.");
   if(tracking?.lot&&Math.abs(allocations.lots.reduce((sum,l)=>sum+Number(l.quantity),0)-Number(quantity))>0.0000001)throw Error("Lot quantities must total the consumed quantity.");
  }
  const key=JSON.stringify([jobId,reservationId,action,quantity,allocations||null]);
  if(requestRef.current?.key!==key)requestRef.current={key,id:crypto.randomUUID()};
  await api.post(path+"/material-action",{requestId:requestRef.current.id,reservationId,action,quantity,...(allocations?{allocations}:{})});
  requestRef.current=null;setActionQty(prev=>({...prev,[reservationId]:""}));setOptions(prev=>{const next={...prev};delete next[reservationId];return next;});await refresh();
 });
 const latest=new Map<string,Receipt>();
 for(const o of state?.operations||[])if(o.receipt)latest.set(o.receipt.reservationId,o.receipt);
 const editable=Boolean(state?.canManage&&!state.quoteApproved&&["request","estimation"].includes(state.status));
 return <section className="rounded-xl border border-slate-200 p-4 space-y-3">
  <div className="flex justify-between"><h3 className="text-sm font-semibold">Job materials</h3><button type="button" onClick={()=>run(async()=>{await refresh()})} disabled={busy} className="text-xs text-indigo-700">Refresh</button></div>
  {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
  {state&&<p className="text-xs text-slate-600">{state.plan?(state.plan.lines.length?"Reviewed material plan":"Reviewed: no materials required"):"Material requirements not reviewed."}</p>}
  {editable&&<>
   <button type="button" onClick={loadCatalogue} disabled={busy} className="text-xs font-semibold text-indigo-700">Load POS stock</button>
   {partial&&<p className="text-xs text-slate-500">Catalogue is limited to the first 200 eligible stock lines.</p>}
   <div className="flex gap-2 flex-wrap">
    <select aria-label="Material and location" value={selected} onChange={e=>setSelected(e.target.value)} className="min-w-0 flex-1 rounded border p-2 text-sm">
      <option value="">Select available stock</option>{catalogue.map((r,i)=><option value={i} key={r.locationId+":"+r.productVariantId}>{r.sku} · {r.name} · {r.locationName} · {r.available} available</option>)}
    </select>
    <input aria-label="Material quantity" value={qty} onChange={e=>setQty(e.target.value)} type="number" min="0.0001" step="0.0001" className="w-24 rounded border p-2 text-sm"/>
    <button type="button" disabled={busy||selected===""||Number(qty)<=0} onClick={()=>{const r=catalogue[Number(selected)];if(!r)return;
      if(draft.some(l=>l.locationId===r.locationId&&l.productVariantId===r.productVariantId)){setError("This material is already selected.");return;}
      setDraft(prev=>[...prev,{locationId:r.locationId,productVariantId:r.productVariantId,quantity:qty}]);setSelected("");setQty("");
    }} className="text-xs text-indigo-700">Add</button>
   </div>
  </>}
  <div className="space-y-1">{(editable?draft:state?.plan?.lines||[]).map((l,i)=>{
   const label=catalogue.find(r=>r.locationId===l.locationId&&r.productVariantId===l.productVariantId);
   return <div key={l.locationId+":"+l.productVariantId} className="flex justify-between text-xs text-slate-600"><span>{label?label.sku+" · "+label.locationName:l.productVariantId} × {l.quantity}</span>{editable&&<button type="button" onClick={()=>setDraft(prev=>prev.filter((_,j)=>i!==j))}>Remove</button>}</div>;
  })}</div>
  {editable&&<button type="button" disabled={busy} onClick={()=>save(draft)} className="rounded bg-indigo-700 px-3 py-2 text-xs font-semibold text-white">{draft.length?"Save material plan":"Confirm no materials"}</button>}
  {state?.operations.map(o=><p key={o.operation_id} className="text-xs text-slate-600">{o.command.action} · {o.command.quantity} · {o.status}{o.command.action==="consume"?" · Finance: "+o.finance_status:""}</p>)}
  {[...latest.values()].filter(r=>Number(r.remaining)>0).map(r=><div key={r.reservationId} className="rounded border p-2 space-y-2">
    <p className="text-xs">Reserved remaining: {r.remaining}</p>
    {state?.canManage&&(r.tracking?.serial||r.tracking?.lot)&&<div className="space-y-2">
     <p className="text-xs text-slate-600">Quantity is reserved. Select exact available serials or lots when consuming stock.</p>
     <button type="button" disabled={busy} onClick={()=>loadAllocations(r.reservationId)} className="text-xs text-indigo-700">Load available allocations</button>
     {options[r.reservationId]?.partial&&<p className="text-xs">Allocation list is limited; refresh or use the POS stock review for additional items.</p>}
     {options[r.reservationId]?.serials.map(s=><label key={s.id} className="flex items-center gap-2 text-xs">
      <input type="checkbox" checked={(serialChoices[r.reservationId]||[]).includes(s.id)} onChange={e=>setSerialChoices(prev=>({...prev,[r.reservationId]:e.target.checked?[...(prev[r.reservationId]||[]),s.id]:(prev[r.reservationId]||[]).filter(x=>x!==s.id)}))}/>{s.serialNumber}
     </label>)}
     {options[r.reservationId]?.lots.map(l=><label key={l.id} className="flex items-center gap-2 text-xs">
      <span>{l.lotNumber} · {l.available} available {l.expiryDate?" · "+l.expiryDate.slice(0,10):""}</span>
      <input type="number" aria-label={"Quantity from lot "+l.lotNumber} min="0" max={l.available} step="0.0001" value={lotChoices[r.reservationId]?.[l.id]||""} onChange={e=>setLotChoices(prev=>({...prev,[r.reservationId]:{...prev[r.reservationId],[l.id]:e.target.value}}))} className="w-24 rounded border p-1 text-xs"/>
     </label>)}
    </div>}
    {state?.canManage&&<div className="flex flex-wrap items-center gap-2">
     <input type="number" aria-label="Actual material quantity" min="0.0001" max={r.remaining} step="0.0001" value={actionQty[r.reservationId]||""} onChange={e=>setActionQty(prev=>({...prev,[r.reservationId]:e.target.value}))} className="w-24 rounded border p-1 text-sm"/>
     <button type="button" disabled={busy||["paid","cancelled","completed","invoiced"].includes(state.status)} onClick={()=>move(r.reservationId,"consume")} className="text-xs font-semibold text-indigo-700">Consume</button>
     <button type="button" disabled={busy} onClick={()=>move(r.reservationId,"release")} className="text-xs font-semibold text-slate-700">Release unused</button>
    </div>}
  </div>)}
 </section>
}
