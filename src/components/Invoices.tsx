import {useUnsavedDraft,mayLeaveDrafts} from "../unsavedDraft";
import React, { useEffect, useMemo, useState } from "react";
import { Job, Employee, Client, BusinessSettings, PaymentRecord } from "../types";
import {
  FileText,
  Search,
  CheckCircle2,
  Clock,
  Eye,
  Plus,
  X,
  Loader2,
  Landmark,
} from "lucide-react";
import { JobDetailModal } from "./JobDetailModal";
import { api, getToken } from "../api";
import { formatMoney } from "../currency";
import { paymentReceiptReference } from "../paymentReceiptReference.js";

type PlanningDepositReview={
  id:string;title:string;client:string;amount:number;
  depositPolicy:'review_pending'|'twenty_percent'|'waived'|null;
};

type PaymentPosition={jobId:string;grossMinor:number;refundMinor:number;creditMinor:number;paidMinor:number;invoiceMinor:number;overpaidMinor:number;outstandingMinor:number;status:'settled'|'overpayment'|'outstanding'};
type Adjustment={id:string;kind:'refund'|'credit_note';payment_id:string|null;amount_minor:number|string;currency:string;evidence_reference:string;reason:string;fingerprint:string;state:string};
type PaymentResponse = {
  payment: PaymentRecord;
  job: Job;
  summary: { paidAmount: number; outstandingAmount: number; fullyPaid: boolean };
};

export function Invoices({
  jobs,
  setJobs,
  reloadJobs,
  canConfirmCustomer,
  employees,
  clients,
  settings,
}: {
  jobs: Job[];
  setJobs: React.Dispatch<React.SetStateAction<Job[]>>;
  reloadJobs: () => Promise<void>;
  canConfirmCustomer?: boolean;
  employees: Employee[];
  clients: Client[];
  settings: BusinessSettings;
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [positions,setPositions]=useState<PaymentPosition[]|null>(null);
  const [adjustmentJob,setAdjustmentJob]=useState<Job|null>(null);
  const [dispatchJob,setDispatchJob]=useState<Job|null>(null);
  const [paymentJob, setPaymentJob] = useState<Job | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [reviewDeposits,setReviewDeposits]=useState<PlanningDepositReview[]>([]);
  const [reviewError,setReviewError]=useState<string|null>(null);
  const [savingReviewId,setSavingReviewId]=useState<string|null>(null);
  const loadReviewDeposits=async()=>{
    try {
      setReviewDeposits(await api.get<PlanningDepositReview[]>("/planning/review-deposits"));
      setReviewError(null);
    }catch(error){
      setReviewError(error instanceof Error?error.message:"Could not load deposit reviews.");
    }
  };
  const saveReviewDeposit=async(job:PlanningDepositReview,
    policy:'twenty_percent'|'waived')=>{
    if(savingReviewId)return;
    if(policy==='waived' && !window.confirm(
      'Waive the initial deposit for '+job.client+'? The invoice balance will remain payable.'
    ))return;
    setSavingReviewId(job.id);setReviewError(null);
    try{
      await api.post('/jobs/'+encodeURIComponent(job.id)+'/review-deposit-policy',{policy});
      await loadReviewDeposits();
      // Server already persisted the policy. Reload only; a whole-ticket PUT
      // here can overwrite a more recent staff update from another browser.
      await reloadJobs();
    }catch(error){
      setReviewError(error instanceof Error?error.message:"Could not save deposit choice.");
    }finally{setSavingReviewId(null)}
  };
  const [invoiceNotice, setInvoiceNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [sendingInvoiceId, setSendingInvoiceId] = useState<string | null>(null);
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);

  const [reviewedDraft,setReviewedDraft]=useState<{jobId:string;fingerprint:string}|null>(null);
  const [reviewingId,setReviewingId]=useState<string|null>(null);
  const reviewDraft=async(job:Job)=>{
    setReviewedDraft(null);setInvoiceNotice(null);setReviewingId(job.id);
    try{
      const draft=await api.post<{fingerprint:string}>("/jobs/"+encodeURIComponent(job.id)+"/invoice-draft");
      const response=await fetch("/api/jobs/"+encodeURIComponent(job.id)+"/invoice.pdf?draft="+encodeURIComponent(draft.fingerprint),
        {headers:{Authorization:"Bearer "+(getToken()||"")},credentials:"same-origin"});
      if(!response.ok){const p=await response.json().catch(()=>({}));throw Error(p.error||"Draft unavailable.");}
      const blob=await response.blob();if(blob.type!=="application/pdf")throw Error("Invalid PDF response.");
      const url=URL.createObjectURL(blob),a=document.createElement("a");
      a.href=url;a.download="DRAFT-"+job.id.slice(0,8)+".pdf";document.body.appendChild(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
      setReviewedDraft({jobId:job.id,fingerprint:draft.fingerprint});
      setInvoiceNotice({error:false,text:"Review the downloaded draft before approving. Any material change invalidates approval."});
    }catch(e){setInvoiceNotice({error:true,text:e instanceof Error?e.message:"Draft review failed."});}
    finally{setReviewingId(null);}
  };
  const approveDraft=async(job:Job)=>{
    if(reviewedDraft?.jobId!==job.id||reviewingId)return;
    if(!window.confirm("Approve the exact downloaded invoice draft? This does not send email."))return;
    setReviewingId(job.id);
    try{
      await api.post("/jobs/"+encodeURIComponent(job.id)+"/approve-invoice",{fingerprint:reviewedDraft.fingerprint});
      setReviewedDraft(null);
      setInvoiceNotice({error:false,text:"Invoice approved. Sending is a separate authorised action."});
      await reloadJobs();
    }catch(e){setInvoiceNotice({error:true,text:e instanceof Error?e.message:"Approval failed."});}
    finally{setReviewingId(null);}
  };
  const sendInvoice = async (job: Job) => {
    const recipient = job.clientEmail || clients.find((c) => c.id === job.clientId)?.email;
    if (!recipient) {
      setInvoiceNotice({ error: true, text: "Add a customer email to this job or its linked client before sending." });
      return;
    }
    if (!window.confirm("Send invoice for " + job.title + " to " + recipient + "?")) return;
    setInvoiceNotice(null);
    setSendingInvoiceId(job.id);
    try {
      const result = await api.post<{ sentTo: string; invoice: string }>("/jobs/" + encodeURIComponent(job.id) + "/send-invoice");
      await reloadJobs();
      setInvoiceNotice({ error: false, text: result.invoice + " accepted by the email service for " + result.sentTo + ". This does not confirm inbox delivery." });
    } catch (error: any) {
      setInvoiceNotice({ error: true, text: error.message || "Invoice could not be sent." });
    } finally {
      setSendingInvoiceId(null);
    }
  };

  const downloadInvoice = async (job: Job) => {
    setInvoiceNotice(null);
    setDownloadingInvoiceId(job.id);
    try {
      const response = await fetch("/api/jobs/" + encodeURIComponent(job.id) + "/invoice.pdf", {
        headers: { Authorization: "Bearer " + (getToken() || "") }, credentials: "same-origin"
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || "PDF generation failed.");
      }
      const blob = await response.blob();
      if (blob.type !== "application/pdf") throw new Error("The server did not return a PDF.");
      const uri = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = uri;
      anchor.download = "INV-" + job.id.slice(0, 8).toUpperCase() + ".pdf";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(uri), 30_000);
    } catch (error: any) {
      setInvoiceNotice({ error: true, text: error.message || "Could not download PDF." });
    } finally {
      setDownloadingInvoiceId(null);
    }
  };
  const currency = settings.currency || "USD";

  const loadPayments = async () => {
    try {
      const [receipts,balances]=await Promise.all([api.get<PaymentRecord[]>("/payments"),api.get<PaymentPosition[]>("/payments/positions")]);
      setPayments(receipts);setPositions(balances);
      setPaymentError(null);
    } catch (error: any) {
      setPositions(null);setPaymentError(error.message || "Could not load recorded payments.");
    }
  };

  useEffect(() => {
    loadPayments();
    loadReviewDeposits();
  }, []);

  const receiptsByJob=useMemo(()=>{
    const index=new Map<string,PaymentRecord[]>();
    for(const payment of payments){
      const list=index.get(payment.jobId)||[];
      list.push(payment);index.set(payment.jobId,list);
    }
    return index;
  },[payments]);
  const positionByJob=useMemo(()=>new Map((positions||[]).map(p=>[p.jobId,p])),[positions]);
  const paidByJob=useMemo(()=>new Map((positions||[]).map(p=>[p.jobId,p.paidMinor/100])),[positions]);

  const invoiceableJobs = jobs.filter(
    (job) =>
      (["review","invoiced","completed","paid"].includes(job.status)) &&
      (job.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        job.client.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  const totalReceived=positions===null?null:positions.reduce((sum,p)=>sum+p.paidMinor/100,0);
  const totalOutstanding=positions===null?null:jobs.filter(j=>["invoiced","completed","paid"].includes(j.status)).reduce((sum,j)=>sum+(positionByJob.get(j.id)?.outstandingMinor||0)/100,0);

  const selectedJob = jobs.find((job) => job.id === selectedJobId);

  const applyPaymentResult = async (result: PaymentResponse) => {
    setJobs((current) => current.map((job) => (job.id === result.job.id ? { ...job, ...result.job } : job)));
    setPaymentJob(null);
    setInvoiceNotice({error:false,text:"Payment recorded. Receipt reference: "+paymentReceiptReference(result.payment.id)});
    await loadPayments();
  };

  return (
    <div className="space-y-6 max-w-[1540px] mx-auto">
      <div>
        <h2 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">Invoices & Payments</h2>
        <p className="text-slate-500 text-sm mt-1">
          Invoice status and cash received are tracked separately. A job can only become Paid after recorded payments cover its value.
        </p>
      </div>

      {/* Only linked FFPRO service jobs in Review appear here. */}
      {reviewDeposits.length > 0 && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-label="Review deposit terms">
          <h3 className="text-base font-semibold text-slate-900">Review deposit decisions</h3>
          <p className="mt-1 text-sm text-slate-500">Choose a 20% deposit or waive it before these jobs are invoiced. A waiver never records a payment.</p>
          <div className="mt-4 divide-y divide-slate-100">
            {reviewDeposits.map(job=>(
              <div key={job.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">{job.title}</p>
                  <p className="text-xs text-slate-500">{job.client} · {formatMoney(Number(job.amount||0),currency)}</p>
                  <p className="mt-1 text-xs text-slate-600">
                    {job.depositPolicy==='waived'?'Deposit waived':
                     job.depositPolicy==='twenty_percent'?'20% deposit selected':'Awaiting reviewer selection'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" disabled={Boolean(savingReviewId)}
                    onClick={()=>saveReviewDeposit(job,'twenty_percent')}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">
                    {savingReviewId===job.id?'Saving…':'Set 20% deposit'}
                  </button>
                  <button type="button" disabled={Boolean(savingReviewId)}
                    onClick={()=>saveReviewDeposit(job,'waived')}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">
                    Waive deposit
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      {reviewError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{reviewError}</p>}
      {invoiceNotice && (
        <div role="status" className={"rounded-xl border px-4 py-3 text-sm " +
          (invoiceNotice.error ? "border-red-200 bg-red-50 text-red-800" : "border-emerald-200 bg-emerald-50 text-emerald-800")}>
          {invoiceNotice.text}
        </div>
      )}
      {paymentError && (
        <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {paymentError}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <MetricCard
          label="Net cash received"
          value={totalReceived===null?"Unavailable":formatMoney(totalReceived,currency)}
          helper={`${payments.filter((payment) => payment.status === "recorded").length} recorded payments`}
          icon={<CheckCircle2 className="w-5 h-5" />}
        />
        <MetricCard
          label="Outstanding"
          value={totalOutstanding===null?"Unavailable":formatMoney(totalOutstanding,currency)}
          helper="Invoiced and completed work"
          icon={<Clock className="w-5 h-5" />}
        />
        <MetricCard
          label="Open Invoices"
          value={jobs.filter((job) => job.status === "invoiced").length.toString()}
          helper="Awaiting settlement"
          icon={<FileText className="w-5 h-5" />}
        />
      </div>

      <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input
            type="text"
            placeholder="Search invoices by job or client..."
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none"
          />
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500">Job / Client</th>
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500">Invoice Value</th>
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500">Received</th>
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500">Outstanding</th>
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500">Status</th>
                <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-500 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {invoiceableJobs.map((job) => {
                const position=positionByJob.get(job.id);
                const received=position?position.paidMinor/100:null;
                const outstanding=position?position.outstandingMinor/100:null;
                return (
                  <tr key={job.id} className="hover:bg-slate-50 transition-colors">
                    <td className="px-5 py-4">
                      <p className="font-semibold text-slate-900">{job.title}</p>
                        <p className="text-xs text-slate-500 mt-0.5">{job.client}</p>
                        {job.invoiceSentAt && <p className="text-xs text-emerald-700 mt-1">
                          Last emailed {new Date(job.invoiceSentAt).toLocaleString()} to {job.invoiceSentTo || "customer"}
                        </p>}
                    </td>
                    <td className="px-5 py-4 font-semibold text-slate-900">{position?formatMoney(position.invoiceMinor/100,currency):"Unavailable"}</td>
                    <td className="px-5 py-4 font-semibold text-emerald-600">
                      {received===null?"Unavailable":formatMoney(received,currency)}
                      {(receiptsByJob.get(job.id)||[]).map(payment=><div key={payment.id} className="mt-2 text-xs font-normal text-slate-600">
                        <span className="font-semibold">Receipt reference</span>
                        <span className="block break-all select-all" title={paymentReceiptReference(payment.id)}>{paymentReceiptReference(payment.id)}</span>
                        {payment.reference&&<span className="block break-all">External reference: {payment.reference}</span>}
                        {payment.status==="voided"&&<span className="block text-amber-800 font-semibold">Voided</span>}
                      </div>)}
                    </td>
                    <td className="px-5 py-4 font-semibold text-slate-900">{outstanding===null?"Unavailable":formatMoney(outstanding,currency)}</td>
                    <td className="px-5 py-4">
                      <span className={`text-[11px] font-bold uppercase tracking-wide px-2.5 py-1 rounded-full ${
                        job.status === "paid"
                          ? "bg-emerald-100 text-emerald-700"
                          : job.status === "completed"
                            ? "bg-green-100 text-green-700"
                            : "bg-indigo-100 text-indigo-700"
                      }`}>
                        {job.status}
                      </span>
                      {position?.status==="overpayment"&&<p className="text-xs font-semibold text-amber-800">Overpayment: {formatMoney(position.overpaidMinor/100,currency)}</p>}
                      {job.status==="paid"&&position?.status==="outstanding"&&<p className="text-xs text-amber-800">Financial adjustment: balance due</p>}
                    </td>
                    <td className="px-5 py-4 text-right">
                      <div className="flex justify-end gap-2">
                        {!job.invoiceSentAt && <>
                          <button type="button" disabled={Boolean(reviewingId)} onClick={()=>reviewDraft(job)}
                            className="px-3 py-2 text-indigo-700 text-xs font-semibold disabled:opacity-50">Review draft</button>
                          {reviewedDraft?.jobId===job.id&&<button type="button" disabled={Boolean(reviewingId)} onClick={()=>approveDraft(job)}
                            className="px-3 py-2 text-emerald-700 text-xs font-semibold">Approve draft</button>}
                        </>}
                        <button type="button" disabled={downloadingInvoiceId === job.id}
                          onClick={() => downloadInvoice(job)}
                          className="px-3 py-2 text-slate-700 hover:bg-slate-100 rounded-lg text-xs font-bold disabled:opacity-50">
                          {downloadingInvoiceId === job.id ? "Preparing..." : "Download PDF"}
                        </button>
                        <button type="button" disabled={Boolean(job.invoiceSentAt) || sendingInvoiceId === job.id}
                          onClick={() => sendInvoice(job)}
                          className="px-3 py-2 text-indigo-700 hover:bg-indigo-50 rounded-lg text-xs font-bold disabled:opacity-50">
                          {sendingInvoiceId === job.id ? "Sending..." : job.invoiceSentAt ? "Invoice issued" : "Email approved invoice"}
                        </button>
                        {outstanding!==null&&outstanding > 0.005 && (
                          <button
                            onClick={() => setPaymentJob(job)}
                            className="px-3 py-2 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors flex items-center gap-2 text-xs font-bold"
                          >
                            <Plus className="w-4 h-4" />
                            Record Payment
                          </button>
                        )}
                        {!job.invoiceSentAt&&<button type="button" className="px-3 py-2 text-xs font-semibold text-amber-800" onClick={()=>setDispatchJob(job)}>Dispatch status</button>}
                        {canConfirmCustomer&&position&&<button type="button" className="px-3 py-2 text-xs font-bold text-amber-800" onClick={()=>setAdjustmentJob(job)}>Reconcile</button>}
                        <button
                          onClick={() => setSelectedJobId(job.id)}
                          className="px-3 py-2 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors flex items-center gap-2 text-xs font-bold"
                        >
                          <Eye className="w-4 h-4" />
                          View Invoice
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {invoiceableJobs.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-6 py-14 text-center text-slate-400">
                    <FileText className="w-10 h-10 opacity-25 mx-auto mb-3" />
                    No invoiced, completed, or paid jobs match this search.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {paymentJob && positionByJob.has(paymentJob.id) && (
        <RecordPaymentModal
          job={{...paymentJob,amount:positionByJob.get(paymentJob.id)!.invoiceMinor/100}}
          currency={currency}
          alreadyPaid={paidByJob.get(paymentJob.id) || 0}
          onClose={() => setPaymentJob(null)}
          onRecorded={applyPaymentResult}
        />
      )}

      {dispatchJob&&<InvoiceDispatchModal job={dispatchJob} canReview={Boolean(canConfirmCustomer)} onClose={()=>setDispatchJob(null)} onChanged={async()=>{setReviewedDraft(null);await reloadJobs();}}/>}
      {adjustmentJob&&canConfirmCustomer&&<PaymentAdjustmentModal key={adjustmentJob.id} job={adjustmentJob} currency={currency} receipts={payments.filter(p=>p.jobId===adjustmentJob.id&&p.status==="recorded")} onClose={()=>setAdjustmentJob(null)} onChanged={async()=>{await loadPayments();await reloadJobs();}}/>}

      {selectedJob && (
        <JobDetailModal
          job={selectedJob}
          employees={employees}
          clients={clients}
          settings={settings}
          onClose={() => setSelectedJobId(null)}
          onChanged={reloadJobs}
          canConfirmCustomer={canConfirmCustomer}
          onUpdate={(updatedJob) => {
            setJobs(jobs.map((job) => (job.id === updatedJob.id ? updatedJob : job)));
          }}
        />
      )}
    </div>
  );
}

function PaymentAdjustmentModal({job,currency,receipts,onClose,onChanged}:{key?:string;job:Job;currency:string;receipts:PaymentRecord[];onClose:()=>void;onChanged:()=>Promise<void>}){
 const [data,setData]=useState<{position:PaymentPosition;adjustments:Adjustment[]}|null>(null);
 const [kind,setKind]=useState<'refund'|'credit_note'>('refund');
 const [paymentId,setPaymentId]=useState('');
 const [amount,setAmount]=useState('');
 const [evidence,setEvidence]=useState('');
 const [reason,setReason]=useState('');
 const [requestId,setRequestId]=useState(()=>crypto.randomUUID());
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 useUnsavedDraft(Boolean(paymentId||amount||evidence||reason||kind!=='refund'),busy);
 const base='/jobs/'+encodeURIComponent(job.id)+'/payment-adjustments';
 async function load(){try{setData(await api.get(base));}catch(e){setError(e instanceof Error?e.message:'Reconciliation unavailable');}}
 useEffect(()=>{void load()},[job.id]);
 async function propose(e:React.FormEvent){
  e.preventDefault();if(busy)return;
  if(!/^\d{1,9}(\.\d{1,2})?$/.test(amount)||Number(amount)<=0||!evidence.trim()||!reason.trim()||(kind==='refund'&&!paymentId)){setError('Enter an exact positive amount, source payment where required, and evidence.');return;}
  setBusy(true);setError('');
  try{
   await api.post(base,{requestId,kind,paymentId:kind==='refund'?paymentId:null,amountMinor:Math.round(Number(amount)*100),currency,evidenceReference:evidence.trim(),reason:reason.trim()});
   setRequestId(crypto.randomUUID());setAmount('');setEvidence('');setReason('');await load();
  }catch(e){setError(e instanceof Error?e.message:'Proposal failed');}finally{setBusy(false)}
 }
 async function approve(a:Adjustment){
  if(busy||!window.confirm('Approve this exact '+a.kind.replace('_',' ')+' of '+formatMoney(Number(a.amount_minor)/100,a.currency)+' against evidence '+a.evidence_reference+'? This records an accounting adjustment; it does not move money.'))return;
  setBusy(true);setError('');
  try{await api.post(base+'/'+encodeURIComponent(a.id)+'/approve',{fingerprint:a.fingerprint});await load();await onChanged();}
  catch(e){setError(e instanceof Error?e.message:'Approval requires reconciliation');}finally{setBusy(false)}
 }
 const field='w-full border border-slate-300 rounded-lg p-2 text-sm';
 return <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Payment reconciliation">
  <div className="bg-white rounded-2xl p-5 max-w-xl w-full max-h-[90vh] overflow-y-auto space-y-4">
   <div className="flex justify-between items-center"><h2 className="font-bold text-slate-900">Payment reconciliation</h2><button type="button" onClick={()=>{if(mayLeaveDrafts())onClose();}} disabled={busy} aria-label="Close"><X className="w-5 h-5"/></button></div>
   <p className="text-sm text-slate-600">{job.title}. Record only externally confirmed refunds or approved commercial credit-note evidence. Approval does not send money or email.</p>
   {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
   {data&&<div className="rounded-lg bg-slate-50 p-3 text-sm space-y-1"><p>Net invoice: {formatMoney(data.position.invoiceMinor/100,currency)}</p><p>Net receipts: {formatMoney(data.position.paidMinor/100,currency)}</p><p className="font-semibold">Status: {data.position.status}</p></div>}
   <form onSubmit={propose} className="space-y-2">
    <label className="block text-sm">Adjustment type<select className={field} value={kind} onChange={e=>setKind(e.target.value as 'refund'|'credit_note')}><option value="refund">Confirmed refund</option><option value="credit_note">Credit note</option></select></label>
    {kind==='refund'&&<label className="block text-sm">Original payment<select className={field} value={paymentId} onChange={e=>setPaymentId(e.target.value)} required><option value="">Select payment</option>{receipts.map(p=><option key={p.id} value={p.id}>{formatMoney(p.amount,currency)} · {paymentReceiptReference(p.id)}{p.reference?" · "+p.reference:""}</option>)}</select></label>}
    <label className="block text-sm">Amount ({currency})<input className={field} value={amount} onChange={e=>setAmount(e.target.value)} inputMode="decimal" required/></label>
    <label className="block text-sm">Bank refund or credit-note reference<input className={field} value={evidence} onChange={e=>setEvidence(e.target.value)} maxLength={180} required/></label>
    <label className="block text-sm">Reason<textarea className={field} value={reason} onChange={e=>setReason(e.target.value)} maxLength={500} required/></label>
    <button disabled={busy||!data} className="bg-slate-900 text-white rounded-lg px-4 py-2 text-sm disabled:opacity-50">Prepare adjustment</button>
   </form>
   <div className="space-y-2">{data?.adjustments.map(a=><div key={a.id} className="border rounded-lg p-3 text-sm"><p className="font-bold">{a.kind.replace('_',' ')} · {formatMoney(Number(a.amount_minor)/100,a.currency)} · {a.state}</p><p>Evidence: {a.evidence_reference}</p><p>{a.reason}</p>{a.state==='pending'&&<button type="button" disabled={busy} className="text-indigo-700 font-bold mt-2" onClick={()=>approve(a)}>Approve exact adjustment</button>}</div>)}</div>
  </div>
 </div>
}

function MetricCard({
  label,
  value,
  helper,
  icon,
}: {
  label: string;
  value: string;
  helper: string;
  icon: React.ReactNode;
}) {
  return (
    <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
      <div className="w-11 h-11 rounded-xl bg-slate-100 text-indigo-600 flex items-center justify-center shrink-0">{icon}</div>
      <div>
        <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">{label}</p>
        <p className="text-2xl font-black text-slate-900 mt-0.5">{value}</p>
        <p className="text-xs text-slate-500 mt-0.5">{helper}</p>
      </div>
    </div>
  );
}

function RecordPaymentModal({
  job,
  currency,
  alreadyPaid,
  onClose,
  onRecorded,
}: {
  job: Job;
  currency: string;
  alreadyPaid: number;
  onClose: () => void;
  onRecorded: (result: PaymentResponse) => Promise<void>;
}) {
  const outstanding = Math.max(0, Number(job.amount || 0) - alreadyPaid);
  const [amount, setAmount] = useState(outstanding.toFixed(2));
  const [method, setMethod] = useState("bank_transfer");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [receivedAt, setReceivedAt] = useState(new Date().toISOString().slice(0, 10));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useUnsavedDraft(Boolean(reference||note||amount!==outstanding.toFixed(2)||method!=="bank_transfer"),submitting);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if(submitting)return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.post<PaymentResponse>("/payments", {
        jobId: job.id,
        amount: Number(amount),
        method,
        reference,
        note,
        receivedAt: new Date(`${receivedAt}T12:00:00`).toISOString(),
      });
      await onRecorded(result);
    } catch (err: any) {
      setError(err.message || "Payment could not be recorded.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-lg bg-white border border-slate-200 rounded-2xl shadow-2xl overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <Landmark className="w-5 h-5 text-emerald-600" />
              Record Confirmed Payment
            </h3>
            <p className="text-xs text-slate-500 mt-1">{job.title} · {job.client}</p>
          </div>
          <button type="button" onClick={()=>{if(mayLeaveDrafts())onClose();}} disabled={submitting} className="p-2 rounded-lg text-slate-400 hover:bg-slate-100">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-800">
            Record this only after you have independently confirmed receipt of the funds. This action can post the payment to FFPRO.
          </div>

          <div className="grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-xl bg-slate-50 p-3">
              <div className="text-xs text-slate-500">Invoice value</div>
              <div className="font-bold text-slate-900 mt-1">{formatMoney(job.amount || 0, currency)}</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-3">
              <div className="text-xs text-slate-500">Outstanding</div>
              <div className="font-bold text-slate-900 mt-1">{formatMoney(outstanding, currency)}</div>
            </div>
          </div>

          <label className="block">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Amount received</span>
            <input
              required
              type="number"
              min="0.01"
              step="0.01"
              max={outstanding}
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl"
            />
          </label>

          <label className="block">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Payment method</span>
            <select value={method} onChange={(event) => setMethod(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl">
              <option value="bank_transfer">Bank transfer</option>
              <option value="cash">Cash</option>
              <option value="card_external">Card / external processor</option>
              <option value="cheque">Cheque</option>
              <option value="other">Other</option>
            </select>
          </label>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <p className="text-xs font-bold text-slate-700">Receipt reference</p>
            <p className="text-sm text-slate-600">Automatically generated when the payment is recorded.</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label>
              <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">{method==="bank_transfer"?"Bank transaction reference (required)":"External payment reference (optional)"}</span>
              <input required={method==="bank_transfer"} value={reference} onChange={(event) => setReference(event.target.value)} maxLength={120} placeholder={method==="bank_transfer"?"Actual bank transaction reference":"External transaction or receipt"} className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl" />
            </label>
            <label>
              <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Date received</span>
              <input required type="date" value={receivedAt} onChange={(event) => setReceivedAt(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl" />
            </label>
          </div>

          <label className="block">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Internal note</span>
            <textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} rows={2} className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl resize-none" />
          </label>

          {error && <div className="text-sm text-rose-600">{error}</div>}
        </div>

        <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
          <button type="button" onClick={onClose} className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button disabled={submitting} type="submit" className="px-4 py-2.5 rounded-xl text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 flex items-center gap-2">
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            Record Payment
          </button>
        </div>
      </form>
    </div>
  );
}


type DispatchRecord={fingerprint:string;recipient:string;state:'sending'|'uncertain'|'not_sent'|'sent';started_at:string;finished_at:string|null;dispatch_message_id:string|null;pdf_sha256:string|null;provider_message_id:string|null};
function InvoiceDispatchModal({job,canReview,onClose,onChanged}:{job:Job;canReview:boolean;onClose:()=>void;onChanged:()=>Promise<void>}){
 const [record,setRecord]=useState<DispatchRecord|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState(''),[evidence,setEvidence]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 useUnsavedDraft(Boolean(evidence),busy);
 const base='/jobs/'+encodeURIComponent(job.id)+'/invoice-dispatch';
 useEffect(()=>{let current=true;api.get<DispatchRecord|null>(base).then(r=>{if(current)setRecord(r)}).catch(e=>{if(current)setError(e instanceof Error?e.message:'Dispatch unavailable')}).finally(()=>{if(current)setLoading(false)});return()=>{current=false}},[base]);
 const eligible=record?.state==='not_sent'||record?.state==='uncertain'||(record?.state==='sending'&&Date.now()-Date.parse(record.started_at)>=300000);
 async function reconcile(){
  if(!record?.dispatch_message_id||!evidence.trim()||!eligible||busy)return;
  const action=record.state==='not_sent'?'release_not_sent':'confirm_accepted';
  if(!window.confirm(action==='release_not_sent'?'Confirm no provider send occurred. Release the claim and require a fresh draft approval?':'Confirm the provider evidence proves this exact message was accepted for the customer recipient. This records acceptance; it does not send email or confirm inbox delivery.'))return;
  setBusy(true);setError('');
  try{const r=await api.post<{state:string;lifecyclePending?:boolean}>(base+'/reconcile',{action,fingerprint:record.fingerprint,messageId:record.dispatch_message_id,evidenceReference:evidence.trim()});
   setNotice(r.state==='released'?'Claim released. Review and approve a new draft before sending.':r.lifecyclePending?'Acceptance recorded. Workflow stage requires reconciliation.':'Provider acceptance recorded. No email resent.');
   await onChanged();setRecord(await api.get<DispatchRecord|null>(base));setEvidence('');
  }catch(e){setError(e instanceof Error?e.message:'Reconciliation failed');}finally{setBusy(false)}
 }
 return <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true" aria-label="Invoice dispatch status"><div className="w-full max-w-lg rounded-xl bg-white p-5 shadow-xl space-y-4">
  <div className="flex items-center justify-between"><h2 className="text-lg font-bold">Invoice dispatch</h2><button type="button" aria-label="Close" disabled={busy} onClick={()=>{if(mayLeaveDrafts())onClose();}}><X className="w-5 h-5"/></button></div>
  {loading?<p>Loading dispatch evidence…</p>:record?<div className="space-y-2 text-sm"><p>Status: <strong>{record.state.replace('_',' ')}</strong></p><p>Customer: {record.recipient}</p><p className="break-all">Message ID: {record.dispatch_message_id||'Legacy dispatch — manual support required'}</p><p>Started: {new Date(record.started_at).toLocaleString()}</p><p className="text-amber-800">Do not resend an uncertain invoice. Check provider evidence for this exact message and recipient.</p></div>:!error&&<p className="text-sm">No outstanding dispatch claim.</p>}
  {record&&canReview&&eligible&&record.dispatch_message_id&&<div className="space-y-2"><label className="block text-sm font-medium">Provider evidence reference<input className="mt-1 block w-full rounded border p-2" maxLength={500} value={evidence} onChange={e=>setEvidence(e.target.value)} disabled={busy}/></label><button type="button" onClick={reconcile} disabled={busy||!evidence.trim()} className="rounded bg-indigo-700 px-4 py-2 text-white text-sm disabled:opacity-50">{record.state==='not_sent'?'Release confirmed not-sent claim':'Record verified recipient acceptance'}</button></div>}
  {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}{notice&&<p role="status" className="text-sm text-emerald-700">{notice}</p>}
 </div></div>
}
