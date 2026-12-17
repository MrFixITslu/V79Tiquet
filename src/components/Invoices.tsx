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

type PlanningDepositReview={
  id:string;title:string;client:string;amount:number;
  depositPolicy:'review_pending'|'twenty_percent'|'waived'|null;
};

type CommercialWorkflow = {
  required: boolean;
  delivery: null | { submission_id: string; evidence_reference: string; submitted_at: string; accepted_at: string | null };
  invoice: null | { fingerprint: string; createdAt: string; createdBy: string; approvedAt: string | null; approvedBy: string | null; canApprove: boolean };
};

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
  const [paymentJob, setPaymentJob] = useState<Job | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [reviewDeposits,setReviewDeposits]=useState<PlanningDepositReview[]>([]);
  const [reviewError,setReviewError]=useState<string|null>(null);
  const [savingReviewId,setSavingReviewId]=useState<string|null>(null);
  const [commercialWorkflow,setCommercialWorkflow]=useState<Record<string,CommercialWorkflow>>({});
  const [deliveryEvidence,setDeliveryEvidence]=useState<Record<string,string>>({});
  const [commercialActionId,setCommercialActionId]=useState<string|null>(null);
  const [commercialError,setCommercialError]=useState<string|null>(null);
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
  const refreshCommercialWorkflow=async(jobId:string)=>{
    const state=await api.get<CommercialWorkflow>("/jobs/"+encodeURIComponent(jobId)+"/commercial-workflow");
    setCommercialWorkflow(current=>({...current,[jobId]:state}));
    return state;
  };
  const governedReviewJobs=jobs.filter(job=>job.status==="review" &&
    ["review_pending","twenty_percent","waived"].includes(String((job as any).depositPolicy||"")));
  useEffect(()=>{
    let active=true;
    Promise.all(governedReviewJobs.map(async job=>{
      try{return [job.id,await api.get<CommercialWorkflow>("/jobs/"+encodeURIComponent(job.id)+"/commercial-workflow")] as const;}
      catch{return [job.id,null] as const;}
    })).then(rows=>{
      if(!active)return;
      setCommercialWorkflow(current=>{
        const next={...current};
        for(const [id,state] of rows)if(state)next[id]=state;
        return next;
      });
    });
    return ()=>{active=false;};
  },[jobs]);
  const submitDeliveryEvidence=async(job:Job)=>{
    const evidenceReference=(deliveryEvidence[job.id]||"").trim();
    if(!evidenceReference)return;
    setCommercialActionId(job.id);setCommercialError(null);
    try{
      await api.post("/jobs/"+encodeURIComponent(job.id)+"/delivery-submission",{evidenceReference});
      await refreshCommercialWorkflow(job.id);
      setDeliveryEvidence(current=>({...current,[job.id]:""}));
    }catch(error:any){setCommercialError(error.message||"Could not submit delivery evidence.");}
    finally{setCommercialActionId(null);}
  };
  const sendCustomerPortal=async(job:Job)=>{
    setCommercialActionId(job.id);setCommercialError(null);
    try{
      await api.post("/jobs/"+encodeURIComponent(job.id)+"/send-portal",{});
      setInvoiceNotice({error:false,text:"Customer portal link accepted by the email service for "+job.client+"."});
    }catch(error:any){setCommercialError(error.message||"Could not send customer portal link.");}
    finally{setCommercialActionId(null);}
  };
  const prepareGovernedInvoice=async(job:Job)=>{
    setCommercialActionId(job.id);setCommercialError(null);
    try{await api.post("/jobs/"+encodeURIComponent(job.id)+"/invoice-draft",{});await refreshCommercialWorkflow(job.id);}
    catch(error:any){setCommercialError(error.message||"Could not prepare invoice draft.");}
    finally{setCommercialActionId(null);}
  };
  const approveGovernedInvoice=async(job:Job,state:CommercialWorkflow)=>{
    if(!state.invoice)return;
    setCommercialActionId(job.id);setCommercialError(null);
    try{await api.post("/jobs/"+encodeURIComponent(job.id)+"/approve-invoice-draft",{fingerprint:state.invoice.fingerprint});await refreshCommercialWorkflow(job.id);}
    catch(error:any){setCommercialError(error.message||"Could not approve invoice draft.");}
    finally{setCommercialActionId(null);}
  };
  const [invoiceNotice, setInvoiceNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [sendingInvoiceId, setSendingInvoiceId] = useState<string | null>(null);
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);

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
      setPayments(await api.get<PaymentRecord[]>("/payments"));
      setPaymentError(null);
    } catch (error: any) {
      setPaymentError(error.message || "Could not load recorded payments.");
    }
  };

  useEffect(() => {
    loadPayments();
    loadReviewDeposits();
  }, []);

  const paidByJob = useMemo(() => {
    const totals = new Map<string, number>();
    for (const payment of payments) {
      if (payment.status !== "recorded") continue;
      totals.set(payment.jobId, (totals.get(payment.jobId) || 0) + Number(payment.amount || 0));
    }
    return totals;
  }, [payments]);

  const invoiceableJobs = jobs.filter(
    (job) =>
      (job.status === "invoiced" || job.status === "completed" || job.status === "paid") &&
      (job.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        job.client.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  const totalReceived = payments
    .filter((payment) => payment.status === "recorded")
    .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);

  const totalOutstanding = jobs
    .filter((job) => job.status === "invoiced" || job.status === "completed")
    .reduce((sum, job) => {
      const paid = paidByJob.get(job.id) || 0;
      return sum + Math.max(0, Number(job.amount || 0) - paid);
    }, 0);

  const selectedJob = jobs.find((job) => job.id === selectedJobId);

  const applyPaymentResult = async (result: PaymentResponse) => {
    setJobs((current) => current.map((job) => (job.id === result.job.id ? { ...job, ...result.job } : job)));
    setPaymentJob(null);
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
      {governedReviewJobs.length>0 && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-label="Delivery and invoice approvals">
          <h3 className="text-base font-semibold text-slate-900">Delivery acceptance and invoice approval</h3>
          <p className="mt-1 text-sm text-slate-500">For governed projects, record delivery evidence, obtain the customer’s acceptance, then have a different team member approve the current invoice draft.</p>
          {commercialError && <p role="alert" className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{commercialError}</p>}
          <div className="mt-4 divide-y divide-slate-100">
            {governedReviewJobs.map(job=>{
              const state=commercialWorkflow[job.id];
              const delivery=state?.delivery;
              const invoice=state?.invoice;
              const busy=commercialActionId===job.id;
              return <div key={job.id} className="py-4 space-y-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">{job.title}</p>
                  <p className="text-xs text-slate-500">{job.client} · {formatMoney(Number(job.amount||0),currency)}</p>
                </div>
                {!state ? <p className="text-xs text-slate-500">Loading workflow status…</p> : (
                  <>
                    {!delivery ? (
                      <div className="flex flex-wrap gap-2">
                        <input aria-label={"Delivery evidence for "+job.title}
                          value={deliveryEvidence[job.id]||""}
                          onChange={event=>setDeliveryEvidence(current=>({...current,[job.id]:event.target.value}))}
                          placeholder="Delivery evidence reference"
                          className="min-w-[240px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm"/>
                        <button type="button" disabled={busy||!(deliveryEvidence[job.id]||"").trim()}
                          onClick={()=>submitDeliveryEvidence(job)}
                          className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
                          {busy?"Saving…":"Submit delivery evidence"}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium text-slate-700">Evidence: {delivery.evidence_reference}</span>
                        {delivery.accepted_at ? <span className="text-emerald-700 font-semibold">Customer accepted</span> :
                          <button type="button" disabled={busy} onClick={()=>sendCustomerPortal(job)}
                            className="rounded-lg border border-slate-200 px-3 py-2 font-semibold text-slate-700 disabled:opacity-50">
                            {busy?"Sending…":"Send customer portal link"}
                          </button>}
                      </div>
                    )}
                    {delivery?.accepted_at && (
                      <div className="flex flex-wrap items-center gap-2">
                        {!invoice ? (
                          <button type="button" disabled={busy} onClick={()=>prepareGovernedInvoice(job)}
                            className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-800 disabled:opacity-50">
                            {busy?"Preparing…":"Prepare invoice draft"}
                          </button>
                        ) : invoice.approvedAt ? (
                          <span className="text-xs font-semibold text-emerald-700">Invoice draft independently approved</span>
                        ) : invoice.canApprove ? (
                          <button type="button" disabled={busy} onClick={()=>approveGovernedInvoice(job,state)}
                            className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 disabled:opacity-50">
                            {busy?"Approving…":"Approve invoice draft"}
                          </button>
                        ) : (
                          <span className="text-xs text-amber-700">A different authorised team member must approve this draft.</span>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>;
            })}
          </div>
        </section>
      )}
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
          label="Cash Received"
          value={formatMoney(totalReceived, currency)}
          helper={`${payments.filter((payment) => payment.status === "recorded").length} recorded payments`}
          icon={<CheckCircle2 className="w-5 h-5" />}
        />
        <MetricCard
          label="Outstanding"
          value={formatMoney(totalOutstanding, currency)}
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
                const received = paidByJob.get(job.id) || 0;
                const outstanding = Math.max(0, Number(job.amount || 0) - received);
                return (
                  <tr key={job.id} className="hover:bg-slate-50 transition-colors">
                    <td className="px-5 py-4">
                      <p className="font-semibold text-slate-900">{job.title}</p>
                        <p className="text-xs text-slate-500 mt-0.5">{job.client}</p>
                        {job.invoiceSentAt && <p className="text-xs text-emerald-700 mt-1">
                          Last emailed {new Date(job.invoiceSentAt).toLocaleString()} to {job.invoiceSentTo || "customer"}
                        </p>}
                    </td>
                    <td className="px-5 py-4 font-semibold text-slate-900">{formatMoney(job.amount || 0, currency)}</td>
                    <td className="px-5 py-4 font-semibold text-emerald-600">{formatMoney(received, currency)}</td>
                    <td className="px-5 py-4 font-semibold text-slate-900">{formatMoney(outstanding, currency)}</td>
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
                    </td>
                    <td className="px-5 py-4 text-right">
                      <div className="flex justify-end gap-2">
                        <button type="button" disabled={downloadingInvoiceId === job.id}
                          onClick={() => downloadInvoice(job)}
                          className="px-3 py-2 text-slate-700 hover:bg-slate-100 rounded-lg text-xs font-bold disabled:opacity-50">
                          {downloadingInvoiceId === job.id ? "Preparing..." : "Download PDF"}
                        </button>
                        <button type="button" disabled={sendingInvoiceId === job.id}
                          onClick={() => sendInvoice(job)}
                          className="px-3 py-2 text-indigo-700 hover:bg-indigo-50 rounded-lg text-xs font-bold disabled:opacity-50">
                          {sendingInvoiceId === job.id ? "Sending..." : job.invoiceSentAt ? "Resend Invoice" : "Email Invoice"}
                        </button>
                        {outstanding > 0.005 && (
                          <button
                            onClick={() => setPaymentJob(job)}
                            className="px-3 py-2 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors flex items-center gap-2 text-xs font-bold"
                          >
                            <Plus className="w-4 h-4" />
                            Record Payment
                          </button>
                        )}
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

      {paymentJob && (
        <RecordPaymentModal
          job={paymentJob}
          currency={currency}
          alreadyPaid={paidByJob.get(paymentJob.id) || 0}
          onClose={() => setPaymentJob(null)}
          onRecorded={applyPaymentResult}
        />
      )}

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

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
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
          <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-400 hover:bg-slate-100">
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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label>
              <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Reference</span>
              <input value={reference} onChange={(event) => setReference(event.target.value)} maxLength={120} placeholder="Bank ref / receipt" className="mt-1.5 w-full px-3 py-2.5 border border-slate-200 rounded-xl" />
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
