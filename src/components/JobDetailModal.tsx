import React, { useState, useEffect } from "react";
import { Job, Employee, JobNote, Client, BusinessSettings } from "../types";
import { formatMoney } from "../currency";
import { api } from "../api";
import {JobMaterialsPanel} from "./JobMaterialsPanel";
import { AgentReplyDraftPanel } from "./AgentReplyDraftPanel";
import { WebsiteEnquiryConfirmation } from "./WebsiteEnquiryConfirmation";
import {
  X,
  FileText,
  CheckCircle2,
  Clock,
  DollarSign,
  User,
  Tag,
  Calendar,
  History,
  Building2,
  Image as ImageIcon,
  Printer,
  MessageSquare,
  Send,
  Sparkles,
  FileSpreadsheet,
  CheckSquare,
  Pencil,
  Check
} from "lucide-react";

export function JobDetailModal({
  job,
  employees,
  clients,
  settings,
  onClose,
  onUpdate,
  onChanged,
  canConfirmCustomer,
}: {
  job: Job;
  employees: Employee[];
  clients: Client[];
  settings: BusinessSettings;
  onClose: () => void;
  onUpdate: (updatedJob: Job) => void;
  onChanged?: () => Promise<void>;
  canConfirmCustomer?: boolean;
}) {
  const [portalPath,setPortalPath]=useState("");
  const [portalBusy,setPortalBusy]=useState(false);
  const [portalNotice,setPortalNotice]=useState("");
  const portalRequest=React.useRef(0);
  useEffect(()=>{
    portalRequest.current++;
    setPortalPath("");setPortalNotice("");setPortalBusy(false);
    return ()=>{portalRequest.current++;};
  },[job.id,job.status,canConfirmCustomer]);
  const copyCustomerPortalLink=async()=>{
    if(!canConfirmCustomer||portalBusy)return;
    const request=++portalRequest.current;
    setPortalBusy(true);setPortalPath("");setPortalNotice("");
    try{
      const r=await api.get<{path:string}>("/jobs/"+encodeURIComponent(job.id)+"/customer-portal-link");
      if(request!==portalRequest.current)return;
      if(!/^\/portal\/[A-Za-z0-9_-]{32,180}$/.test(r.path))throw new Error("Invalid customer portal link.");
      setPortalPath(r.path);
      try{
        await navigator.clipboard.writeText(new URL(r.path,window.location.origin).href);
        if(request===portalRequest.current)setPortalNotice("Customer portal link copied. Share only with the intended customer.");
      }catch{
        if(request===portalRequest.current)setPortalNotice("Clipboard unavailable. Select the link below to copy it manually.");
      }
    }catch(e){if(request===portalRequest.current)setPortalNotice(e instanceof Error?e.message:"Customer portal unavailable.");}
    finally{if(request===portalRequest.current)setPortalBusy(false);}
  };
  const [delivery,setDelivery]=useState<{submissionId:string;evidenceReference:string;submittedAt:string;acceptedAt:string|null}|null>(null);
  const [deliveryLoaded,setDeliveryLoaded]=useState(false);
  const [deliveryEvidence,setDeliveryEvidence]=useState("");
  const [deliveryBusy,setDeliveryBusy]=useState(false);
  const [deliveryError,setDeliveryError]=useState("");
  useEffect(()=>{
    let active=true;setDeliveryLoaded(false);setDelivery(null);setDeliveryEvidence("");setDeliveryError("");
    api.get<{delivery:typeof delivery}>("/jobs/"+encodeURIComponent(job.id)+"/commercial-status")
      .then(result=>{if(active){setDelivery(result.delivery);setDeliveryLoaded(true);}})
      .catch(e=>{if(active)setDeliveryError(e instanceof Error?e.message:"Delivery state unavailable.");});
    return()=>{active=false;};
  },[job.id,job.status]);
  const submitDeliveryEvidence=async()=>{
    if(deliveryBusy||!deliveryLoaded||!deliveryEvidence.trim())return;
    setDeliveryBusy(true);setDeliveryError("");
    try{
      await api.post("/jobs/"+encodeURIComponent(job.id)+"/submit-delivery",{evidenceReference:deliveryEvidence.trim()});
      const r=await api.get<{delivery:typeof delivery}>("/jobs/"+encodeURIComponent(job.id)+"/commercial-status");
      setDelivery(r.delivery);
      if(onChanged)await onChanged();
    }catch(e){setDeliveryError(e instanceof Error?e.message:"Delivery submission failed.");}
    finally{setDeliveryBusy(false);}
  };
  const [invoiceNotes, setInvoiceNotes] = useState(job.invoiceNotes || "");
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [cancelReason, setCancelReason] = useState("Customer requested cancellation");
  const [ticketActionLoading, setTicketActionLoading] = useState(false);
  const [ticketActionError, setTicketActionError] = useState<string | null>(null);
  const [editingDueDate,setEditingDueDate]=useState(false);
  const [dueDateDraft,setDueDateDraft]=useState(job.dueDate?.slice(0,10)||"");
  const [dueDateSaving,setDueDateSaving]=useState(false);
  const saveDueDate=async()=>{
    if(dueDateSaving || ["completed","paid","cancelled"].includes(job.status))return;
    setDueDateSaving(true);setTicketActionError(null);
    try{
      const result=await api.put<{job:Job}>("/jobs/"+encodeURIComponent(job.id)+"/due-date",
        {dueDate:dueDateDraft||null});
      // The narrow endpoint owns this update. Reload the canonical ticket;
      // do not echo its whole payload through the generic job sync setter.
      if (onChanged) await onChanged();
      else onUpdate(result.job);
      setEditingDueDate(false);
    }catch(error){
      setTicketActionError(error instanceof Error?error.message:"The due date could not be saved.");
    }finally{setDueDateSaving(false)}
  };

  const submitCancel = async () => {
    if (cancelReason.trim().length < 5 || ticketActionLoading) return;
    setTicketActionLoading(true);
    setTicketActionError(null);
    try {
      await api.post("/jobs/" + encodeURIComponent(job.id) + "/cancel", { reason: cancelReason.trim() });
      if (onChanged) await onChanged();
      onClose();
    } catch (error: any) {
      setTicketActionError(error.message || "Could not cancel ticket.");
    } finally {
      setTicketActionLoading(false);
    }
  };

  const submitReopen = async () => {
    if (ticketActionLoading || !window.confirm("Reopen this cancelled ticket as a new Request?")) return;
    setTicketActionLoading(true);
    setTicketActionError(null);
    try {
      await api.post("/jobs/" + encodeURIComponent(job.id) + "/reopen");
      if (onChanged) await onChanged();
      onClose();
    } catch (error: any) {
      setTicketActionError(error.message || "Could not reopen ticket.");
    } finally {
      setTicketActionLoading(false);
    }
  };
  const [showDocPreview, setShowDocPreview] = useState(false);
  const [docType, setDocType] = useState<"estimate" | "work_order" | "invoice">("invoice");
  const [newNote, setNewNote] = useState("");
  const [editingAmount, setEditingAmount] = useState(false);
  const [amountDraft, setAmountDraft] = useState(job.amount != null ? String(job.amount) : "");

  const handleSaveAmount = () => {
    const trimmed = amountDraft.trim();
    if (trimmed === "") {
      onUpdate({ ...job, amount: undefined });
      setEditingAmount(false);
      return;
    }
    const parsed = parseFloat(trimmed);
    if (isNaN(parsed) || parsed < 0) return;
    onUpdate({ ...job, amount: parsed });
    setEditingAmount(false);
  };

  const handleCancelAmount = () => {
    setAmountDraft(job.amount != null ? String(job.amount) : "");
    setEditingAmount(false);
  };

  const handleSaveNotes = () => {
    onUpdate({ ...job, invoiceNotes });
  };

  const handleAddNote = () => {
    if (!newNote.trim()) return;
    const note: JobNote = {
      id: crypto.randomUUID(),
      text: newNote,
      timestamp: new Date().toISOString(),
      user: "Current User",
    };
    onUpdate({ ...job, notes: [...(job.notes || []), note] });
    setNewNote("");
  };

  // Find full client details. Client.company can legitimately be null (a
  // client with no company name on file) even though the type says
  // `string` — the DB stores an empty company as NULL. Without the `?.`
  // here, any job with no directly-linked clientId (common for jobs still
  // in Estimation, created before a client is picked) would throw trying
  // to call .toLowerCase() on that null for every non-matching client in
  // the list, crashing the whole modal to a blank screen.
  const clientDetails = clients.find(
    (c) => c.id === job.clientId || c.company?.toLowerCase() === job.client?.toLowerCase()
  );

  const getDocTitle = () => {
    switch (docType) {
      case "estimate":
        return "Estimate & Proposal";
      case "work_order":
        return "Work Order";
      case "invoice":
        return "Commercial Invoice";
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-3">
            <h3 className="text-xl font-bold text-slate-900">{job.title}</h3>
            <span
              className={`text-xs font-bold uppercase tracking-wider px-2 py-1 rounded-md ${
                job.priority === "high"
                  ? "bg-red-100 text-red-700"
                  : job.priority === "medium"
                    ? "bg-yellow-100 text-yellow-700"
                    : "bg-slate-200 text-slate-700"
              }`}
            >
              {job.priority}
            </span>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-full hover:bg-slate-200 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto flex-1 space-y-6">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-100">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wider mb-1 flex items-center gap-1">
                <User className="w-3 h-3" /> Client
              </p>
              <p className="font-semibold text-slate-900 truncate">
                {job.client}
              </p>
            </div>
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-100">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wider mb-1 flex items-center gap-1">
                <Clock className="w-3 h-3" /> Status
              </p>
              <p className="font-semibold text-slate-900 capitalize">
                {job.status.replace("-", " ")}
              </p>
            </div>
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-100">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wider mb-1 flex items-center gap-1">
                <DollarSign className="w-3 h-3" /> Amount
              </p>
              {editingAmount ? (
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    autoFocus
                    value={amountDraft}
                    onChange={(e) => setAmountDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveAmount();
                      if (e.key === "Escape") handleCancelAmount();
                    }}
                    placeholder="0.00"
                    className="w-full px-2 py-1 bg-white border border-slate-300 rounded-lg text-sm font-semibold text-slate-900 outline-none focus:ring-2 focus:ring-indigo-500/20"
                  />
                  <button onClick={handleSaveAmount} className="p-1 text-emerald-600 hover:bg-emerald-50 rounded-lg shrink-0">
                    <Check className="w-4 h-4" />
                  </button>
                  <button onClick={handleCancelAmount} className="p-1 text-slate-400 hover:bg-slate-100 rounded-lg shrink-0">
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setEditingAmount(true)}
                  disabled={Boolean(job.invoiceSentAt) || job.status === "cancelled"}
                  className="font-semibold text-slate-900 flex items-center gap-1.5 group w-full text-left"
                >
                  {job.amount ? formatMoney(job.amount, settings.currency) : "TBD"}
                  <Pencil className="w-3 h-3 text-slate-300 group-hover:text-slate-500 transition-colors" />
                </button>
              )}
            </div>
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-100">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wider mb-1 flex items-center gap-1">
                <Calendar className="w-3 h-3" /> Due Date
              </p>
              {editingDueDate ? (
                <div className="space-y-2">
                  <input aria-label="Edit ticket due date" type="date" value={dueDateDraft}
                    onChange={e=>setDueDateDraft(e.target.value)} disabled={dueDateSaving}
                    className="w-full rounded-md border border-slate-300 p-1 text-sm" />
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={dueDateSaving} onClick={saveDueDate}
                      className="text-xs font-semibold text-indigo-700">Save date</button>
                    <button type="button" disabled={dueDateSaving} onClick={()=>{setDueDateDraft(job.dueDate?.slice(0,10)||"");setEditingDueDate(false)}}
                      className="text-xs text-slate-600">Cancel</button>
                  </div>
                </div>
              ):(
                <button type="button" onClick={()=>setEditingDueDate(true)}
                  disabled={["completed","paid","cancelled"].includes(job.status)}
                  className="font-semibold text-slate-900 flex items-center gap-1 text-left disabled:opacity-60">
                  {job.dueDate?new Date(job.dueDate+"T12:00:00").toLocaleDateString():"Not set"}
                  <Pencil className="w-3 h-3 text-slate-400" />
                </button>
              )}
            </div>
          </div>

          <JobMaterialsPanel jobId={job.id}/>
          {["in-progress","review","completed","invoiced","paid"].includes(job.status) && (
            <section className="rounded-xl border border-slate-200 p-4 space-y-3">
              <h3 className="text-sm font-semibold">Delivery and customer acceptance</h3>
              {canConfirmCustomer && <div className="space-y-2">
                <button type="button" disabled={portalBusy} onClick={copyCustomerPortalLink}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-indigo-700 disabled:opacity-50">
                  {portalBusy?"Loading link…":"Copy Customer Portal Link"}
                </button>
                {portalNotice && <p role="status" className="text-xs text-slate-600">{portalNotice}</p>}
                {portalPath && <div className="space-y-2">
                  <input readOnly aria-label="Customer portal link" value={new URL(portalPath,window.location.origin).href}
                    onFocus={e=>e.currentTarget.select()} className="w-full rounded-lg border border-slate-300 p-2 text-xs"/>
                  <a href={portalPath} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-indigo-700">Open Customer Portal</a>
                </div>}
              </div>}
              {deliveryError && <p role="alert" className="text-sm text-red-700">{deliveryError}</p>}
              {delivery ? <div className="text-sm text-slate-600">
                <p>{delivery.evidenceReference}</p>
                <p>{delivery.acceptedAt?"Accepted: "+new Date(delivery.acceptedAt).toLocaleString():"Awaiting customer acceptance in the portal"}</p>
              </div> : deliveryLoaded && ["in-progress","review","completed"].includes(job.status) && <>
                <label className="block text-xs font-semibold">Delivery evidence reference
                  <input maxLength={500} value={deliveryEvidence} onChange={e=>setDeliveryEvidence(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm" placeholder="Approved deliverable or handover reference"/>
                </label>
                <button type="button" disabled={deliveryBusy||!deliveryEvidence.trim()} onClick={submitDeliveryEvidence}
                  className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  Submit for customer acceptance
                </button>
              </>}
            </section>
          )}
          {ticketActionError && (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{ticketActionError}</p>
          )}
          {job.intakeEventId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(job.intakeEventId) && (
            <WebsiteEnquiryConfirmation job={job} canConfirmCustomer={canConfirmCustomer} onChanged={onChanged} />
          )}
          {job.status === "cancelled" ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2">
              <p className="font-semibold text-sm text-slate-800">Ticket cancelled and archived</p>
              <p className="text-sm text-slate-600">Reason: {job.cancellationReason || "Not recorded"}</p>
              <p className="text-xs text-slate-500">{job.cancelledAt ? new Date(job.cancelledAt).toLocaleString() : ""} {job.cancelledBy || ""}</p>
              <button type="button" disabled={ticketActionLoading} onClick={submitReopen} className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Reopen Ticket</button>
            </div>
          ) : !["invoiced", "completed", "paid"].includes(job.status) && (
            <div className="border-t border-slate-100 pt-4 space-y-3">
              <button type="button" onClick={() => setShowCancelConfirm(!showCancelConfirm)} className="text-sm font-semibold text-red-700 hover:underline">Cancel Ticket</button>
              {showCancelConfirm && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-4 space-y-3">
                  <p className="text-sm text-red-900">Cancellation removes this ticket from active work, not from your records. Already billed or paid jobs cannot be cancelled here.</p>
                  <label className="block text-sm font-semibold text-slate-800" htmlFor="cancellation-reason">Reason</label>
                  <textarea id="cancellation-reason" value={cancelReason} maxLength={500} rows={2} onChange={(e) => setCancelReason(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 p-2 text-sm" />
                  <div className="flex gap-2">
                    <button type="button" disabled={ticketActionLoading || cancelReason.trim().length < 5} onClick={submitCancel}
                      className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Confirm Cancellation</button>
                    <button type="button" onClick={() => setShowCancelConfirm(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">Back</button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div>
              <h4 className="text-sm font-semibold text-slate-900 mb-2 flex items-center gap-2">
                <User className="w-4 h-4 text-indigo-500" /> Assigned To
              </h4>
              <select
                value={job.assignedTo || ""}
                onChange={(e) =>
                  onUpdate({ ...job, assignedTo: e.target.value })
                }
                className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 bg-white"
              >
                <option value="">Unassigned</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.name}>
                    {emp.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <h4 className="text-sm font-semibold text-slate-900 mb-2 flex items-center gap-2">
                <Tag className="w-4 h-4 text-indigo-500" /> Tags (comma separated)
              </h4>
              <input
                type="text"
                value={job.tags?.join(", ") || ""}
                onChange={(e) =>
                  onUpdate({
                    ...job,
                    tags: e.target.value.split(",").map((t) => t.trim()),
                  })
                }
                placeholder="e.g. urgent, design, web"
                className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>
          </div>

          <div>
            <h4 className="text-sm font-semibold text-slate-900 mb-2">
              Description
            </h4>
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 text-slate-700 text-sm whitespace-pre-wrap">
              {job.description || "No description provided."}
            </div>
          </div>

          {/* Document Generation Options - 100% Automated, non-AI */}
          <div className="border-t border-slate-100 pt-6">
            <h4 className="text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
              <FileSpreadsheet className="w-4 h-4 text-indigo-500" />
              Automated Business Documents
            </h4>
            <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-4">
              <p className="text-xs text-slate-500">
                Generate secure, professional, compliant documents automatically based on active job status and parameters.
              </p>
              
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDocType("estimate");
                    setShowDocPreview(true);
                  }}
                  className="flex flex-col items-center justify-center p-3 bg-white border border-slate-200 rounded-xl hover:border-indigo-500 hover:shadow-sm transition-all"
                >
                  <FileText className="w-5 h-5 text-amber-500 mb-1" />
                  <span className="text-[10px] font-bold text-slate-700 uppercase">Estimate</span>
                  <span className="text-[8px] text-slate-400 mt-0.5">Prop / Pricing</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDocType("work_order");
                    setShowDocPreview(true);
                  }}
                  className="flex flex-col items-center justify-center p-3 bg-white border border-slate-200 rounded-xl hover:border-indigo-500 hover:shadow-sm transition-all"
                >
                  <CheckSquare className="w-5 h-5 text-indigo-500 mb-1" />
                  <span className="text-[10px] font-bold text-slate-700 uppercase">Work Order</span>
                  <span className="text-[8px] text-slate-400 mt-0.5">Ops / Assignee</span>
                </button>

                <button
                  type="button"
                  disabled={job.status === "cancelled"}
                  onClick={() => {
                    setDocType("invoice");
                    setShowDocPreview(true);
                  }}
                  className="flex flex-col items-center justify-center p-3 bg-white border border-slate-200 rounded-xl hover:border-indigo-500 hover:shadow-sm transition-all"
                >
                  <Printer className="w-5 h-5 text-emerald-500 mb-1" />
                  <span className="text-[10px] font-bold text-slate-700 uppercase">Invoice</span>
                  <span className="text-[8px] text-slate-400 mt-0.5">Billing / Receipt</span>
                </button>
              </div>
            </div>
          </div>

          <AgentReplyDraftPanel jobId={job.id} />

          <div className="border-t border-slate-100 pt-6">
            <h4 className="text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-indigo-500" /> Job Notes
            </h4>
            <div className="space-y-4 mb-4">
              {job.notes?.map((note) => (
                <div key={note.id} className="bg-slate-50 p-3 rounded-xl border border-slate-100">
                  <p className="text-sm text-slate-700 mb-1">{note.text}</p>
                  <p className="text-[10px] text-slate-400 font-medium uppercase tracking-wider">
                    {note.user} • {new Date(note.timestamp).toLocaleString()}
                  </p>
                </div>
              ))}
              {(!job.notes || job.notes.length === 0) && (
                <p className="text-sm text-slate-400 italic">No notes yet.</p>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newNote}
                onChange={(e) => setNewNote(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddNote()}
                placeholder="Add a note..."
                className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
              <button
                onClick={handleAddNote}
                className="bg-indigo-600 text-white p-2 rounded-lg hover:bg-indigo-700 transition-colors"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>

          {job.activityLog && job.activityLog.length > 0 && (
            <div className="border-t border-slate-100 pt-6">
              <h4 className="text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
                <History className="w-4 h-4 text-indigo-500" /> Activity Log
              </h4>
              <div className="space-y-4">
                {job.activityLog
                  .slice()
                  .reverse()
                  .map((log) => (
                    <div key={log.id} className="flex gap-3">
                      <div className="w-1.5 h-1.5 rounded-full bg-slate-300 mt-1.5 shrink-0" />
                      <div>
                        <p className="text-sm text-slate-700">{log.action}</p>
                        <p className="text-[10px] text-slate-400 font-medium uppercase tracking-wider">
                          {log.user} •{" "}
                          {new Date(log.timestamp).toLocaleString()}
                        </p>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {job.status === "invoiced" ||
          job.status === "completed" ||
          invoiceNotes ? (
            <div className="border-t border-slate-100 pt-6 space-y-4">
              <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <FileText className="w-4 h-4 text-indigo-500" />
                Line Item Details
              </h4>
              <textarea
                value={invoiceNotes}
                onChange={(e) => setInvoiceNotes(e.target.value)}
                onBlur={handleSaveNotes}
                disabled={Boolean(job.invoiceSentAt) || job.status === "cancelled"}
                rows={4}
                className="w-full px-4 py-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-colors resize-none text-sm text-slate-700"
                placeholder="Enter document line items (e.g., 1. Web Design - $500)..."
              />
            </div>
          ) : null}
        </div>
      </div>

      {/* Dynamic Document Preview Screen */}
      {showDocPreview && (
        <div className="fixed inset-0 bg-slate-900/90 backdrop-blur-md flex items-center justify-center z-[60] p-4 overflow-y-auto">
          <div className="bg-white w-full max-w-3xl my-8 rounded-none shadow-2xl p-12 relative print:p-0 print:shadow-none print:my-0">
            <button
              onClick={() => setShowDocPreview(false)}
              className="absolute top-4 right-4 text-slate-400 hover:text-slate-600 print:hidden"
            >
              <X className="w-6 h-6" />
            </button>

            {/* Document Header */}
            <div className="flex justify-between items-start mb-12">
              <div>
                {settings.logoUrl && (
                  <img src={settings.logoUrl} alt="Logo" className="h-16 mb-4 object-contain" referrerPolicy="no-referrer" />
                )}
                <h2 className="text-2xl font-bold text-slate-900">{settings.name}</h2>
                <p className="text-sm text-slate-500 max-w-xs">{settings.address}</p>
                <p className="text-sm text-slate-500">{settings.email} | {settings.phone}</p>
              </div>
              <div className="text-right">
                <h1 className="text-3xl font-light text-slate-400 uppercase tracking-widest mb-4">
                  {getDocTitle()}
                </h1>
                <p className="text-sm font-bold text-slate-900">
                  REF #: {docType.toUpperCase().slice(0, 3)}-{job.id.slice(0, 8).toUpperCase()}
                </p>
                <p className="text-sm text-slate-500">Date: {new Date().toLocaleDateString()}</p>
                {docType === "estimate" && (
                  <p className="text-xs text-amber-600 font-bold mt-1">Valid for 30 Days</p>
                )}
                {docType === "work_order" && job.dueDate && (
                  <p className="text-xs text-indigo-600 font-bold mt-1">Target: {new Date(job.dueDate).toLocaleDateString()}</p>
                )}
                {docType === "invoice" && job.status === "paid" && (
                  <div className="inline-block mt-2 px-3 py-1 border-2 border-emerald-500 text-emerald-500 rounded font-bold uppercase text-xs tracking-widest rotate-[-5deg]">
                    Fully Paid
                  </div>
                )}
              </div>
            </div>

            {/* Document Addresses */}
            <div className="grid grid-cols-2 gap-12 mb-12 border-t border-b border-slate-100 py-6">
              <div>
                <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">
                  {docType === "work_order" ? "Client / Location:" : "Bill To / Recipient:"}
                </h4>
                <p className="font-bold text-slate-900">{job.client}</p>
                {clientDetails ? (
                  <div className="text-sm text-slate-500 space-y-0.5 mt-1">
                    <p>{clientDetails.name}</p>
                    <p>{clientDetails.email}</p>
                    <p>{clientDetails.phone}</p>
                    <p className="max-w-xs">{clientDetails.address}</p>
                  </div>
                ) : (
                  <p className="text-sm text-slate-400 italic">No additional client contact details registered.</p>
                )}
              </div>

              <div>
                <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Scope of Project:</h4>
                <p className="font-bold text-slate-900">{job.title}</p>
                <p className="text-sm text-slate-500 mt-1 line-clamp-4">{job.description}</p>
                {docType === "work_order" && job.assignedTo && (
                  <div className="mt-3 bg-slate-50 p-2 rounded border border-slate-100 text-xs">
                    <span className="font-bold text-slate-600">Assigned Operator:</span> {job.assignedTo}
                  </div>
                )}
              </div>
            </div>

            {/* Document Details / Line Items */}
            {docType !== "work_order" ? (
              <table className="w-full mb-12">
                <thead>
                  <tr className="border-b-2 border-slate-900">
                    <th className="text-left py-3 text-xs font-bold uppercase tracking-widest">Description / Line Items</th>
                    <th className="text-right py-3 text-xs font-bold uppercase tracking-widest">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {invoiceNotes.split('\n').filter(line => line.trim()).map((line, i) => (
                    <tr key={i}>
                      <td className="py-4 text-sm text-slate-700">{line}</td>
                      <td className="py-4 text-right text-sm font-medium text-slate-900">
                        {line.includes('$') ? line.split('$')[1] : line.includes('EC$') ? line.split('EC$')[1] : '-'}
                      </td>
                    </tr>
                  ))}
                  {!invoiceNotes && (
                    <tr>
                      <td className="py-4 text-sm text-slate-700">{job.title} - Full Scope</td>
                      <td className="py-4 text-right text-sm font-medium text-slate-900">
                        {formatMoney(job.amount || 0, settings.currency)}
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-slate-900">
                    <td className="py-6 text-right font-bold text-slate-900 uppercase tracking-widest">Total Value</td>
                    <td className="py-6 text-right text-xl font-bold text-indigo-600">
                      {formatMoney(job.amount || 0, settings.currency)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            ) : (
              // Work Order Operations Checklist
              <div className="mb-12 space-y-6">
                <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest border-b border-slate-200 pb-2">
                  Operations Checklist & Compliance
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="border border-slate-200 p-4 rounded-xl space-y-3">
                    <div className="flex items-center gap-2 text-xs font-bold text-slate-700 uppercase">
                      <CheckSquare className="w-4 h-4 text-indigo-500" /> Standard Deliverables
                    </div>
                    <ul className="text-xs text-slate-500 space-y-2 list-disc pl-4">
                      <li>Deliver complete project scope according to description.</li>
                      <li>Check all code, design templates, and marketing parameters.</li>
                      <li>Internal test and quality review complete.</li>
                    </ul>
                  </div>
                  <div className="border border-slate-200 p-4 rounded-xl space-y-3">
                    <div className="flex items-center gap-2 text-xs font-bold text-slate-700 uppercase">
                      <Clock className="w-4 h-4 text-indigo-500" /> Completion Logs
                    </div>
                    <p className="text-xs text-slate-500">
                      Assigned employee must log active labor hours under payroll sheet. Review is required by management before invoice submission.
                    </p>
                  </div>
                </div>

                <div className="pt-8 grid grid-cols-2 gap-12 text-center text-xs">
                  <div>
                    <div className="border-b border-slate-300 h-8" />
                    <p className="mt-2 text-slate-400 font-bold uppercase">Customer Acceptance Signature</p>
                  </div>
                  <div>
                    <div className="border-b border-slate-300 h-8" />
                    <p className="mt-2 text-slate-400 font-bold uppercase">Operator Signature</p>
                  </div>
                </div>
              </div>
            )}

            {/* Document Footer */}
            <div className="border-t border-slate-100 pt-8">
              <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Terms & Compliances:</h4>
              <p className="text-xs text-slate-500 leading-relaxed">
                {docType === "estimate" 
                  ? "This estimate is based on the current scope description and holds no binding contract until acceptance."
                  : docType === "work_order"
                  ? "All operational tasks must be handled in compliance with local workspace laws."
                  : settings.paymentTerms}
                <br />
                Thank you for your ongoing partnership!
              </p>
            </div>

            <div className="mt-12 flex justify-center print:hidden">
              <button
                onClick={() => window.print()}
                className="bg-slate-900 text-white px-8 py-3 rounded-xl font-bold flex items-center gap-2 hover:bg-slate-800 transition-all shadow-xl"
              >
                <Printer className="w-5 h-5" />
                Print Document
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
