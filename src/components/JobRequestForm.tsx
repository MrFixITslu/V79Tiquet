import React, { useRef, useState } from 'react';
import {useUnsavedDraft} from '../unsavedDraft';
import {api,getApiScope} from '../api';
import { Job, Employee, Client } from '../types';
import { Send, Sparkles, AlertCircle, Building2, Plus } from 'lucide-react';

interface JobRequestFormProps {
  onSave: (job: Job) => Promise<void>;
  employees: Employee[];
  clients: Client[];
  className?: string;
}

export function JobRequestForm({ onSave, employees, clients, className = "" }: JobRequestFormProps) {
  const [title, setTitle] = useState('');
  const [clientId, setClientId] = useState('');
  const [description, setDescription] = useState('');
  const [marketingReference,setMarketingReference]=useState('');
  const [lookup,setLookup]=useState<{reference:string;message:string}|null>(null);
  const [checking,setChecking]=useState(false);
  const referenceValid=(v:string)=>/^cust-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
  async function checkReference(){
    const ref=marketingReference.trim().toLowerCase(),scope=getApiScope();
    if(!referenceValid(ref)){setLookup({reference:ref,message:"Enter the exact cust-UUID."});return;}
    setChecking(true);setLookup(null);
    try{
      const result=await api.get<{reference:string;status:string;jobId?:string}>("/marketing-handoffs/"+encodeURIComponent(ref));
      if(scope!==getApiScope()||result.reference!==ref)return;
      setLookup({reference:ref,message:result.status==="not-claimed"?"No manual claim in this workspace. Confirm the source and client before submitting.":result.jobId?"Existing claim: "+result.jobId+". Reconcile before creating another request.":"Lookup could not be verified."});
    }catch{if(scope===getApiScope())setLookup({reference:ref,message:"Lookup unavailable. Do not assume the enquiry is unclaimed."});}
    finally{setChecking(false);}
  }

  const [priority, setPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [amount, setAmount] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [assignedTo, setAssignedTo] = useState("");
  const [isSubmitted, setIsSubmitted] = useState(false);

  const [saving,setSaving]=useState(false),[saveError,setSaveError]=useState("");
  const inFlight=useRef(false),request=useRef<Job|null>(null);
  const dirty=Boolean(title||clientId||description||marketingReference||priority!=="medium"||amount||dueDate||assignedTo||request.current);
  const clearDirty=useUnsavedDraft(dirty,saving);
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if(inFlight.current||checking)return;
    if(marketingReference.trim()&&!referenceValid(marketingReference.trim())){setSaveError("Enter the exact Marketing enquiry ID (cust-UUID).");return;}
    inFlight.current=true;setSaving(true);setSaveError("");
    const selectedClient = clients.find(c => c.id === clientId);
    
    const job:Job=request.current||{
      id:crypto.randomUUID(),createdAt:new Date().toISOString(),
      title,
      client: selectedClient?.company || "Unknown Client",
      clientId: clientId || undefined,
      description,
      ...(marketingReference.trim()?{marketingEnquiryReference:marketingReference.trim().toLowerCase()}:{}),
      status: "request",
      priority,
      amount: amount ? parseFloat(amount) : undefined,
      dueDate: dueDate || undefined,
      assignedTo: assignedTo || undefined,
      activityLog: [
        {
          id: crypto.randomUUID(),
          action: "Job request created",
          timestamp: new Date().toISOString(),
          user: "System",
        },
      ],
    };
    request.current=job;
    try {
      await onSave(job);
      request.current=null;clearDirty();
    }catch(error){
      setSaveError("Save not confirmed. Reference "+job.id+". Retry the exact request or reconcile this reference before creating another. "+(error instanceof Error?error.message:""));
      return;
    }finally{inFlight.current=false;setSaving(false);}

    // Reset form
    setTitle("");
    setClientId("");
    setDescription("");
    setMarketingReference("");setLookup(null);
    setPriority("medium");
    setAmount("");
    setDueDate("");
    setAssignedTo("");
    
    // Show success state
    setIsSubmitted(true);
    setTimeout(() => setIsSubmitted(false), 3000);
  };

  if (isSubmitted) {
    return (
      <div className={`bg-emerald-50 border border-emerald-100 rounded-2xl p-8 text-center ${className}`}>
        <div className="w-16 h-16 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto mb-4">
          <Send className="w-8 h-8" />
        </div>
        <h3 className="text-xl font-bold text-emerald-900 mb-2">Request Submitted!</h3>
        <p className="text-emerald-700">The new job request has been added to the pipeline.</p>
        <button 
          onClick={() => setIsSubmitted(false)}
          className="mt-6 text-emerald-600 font-medium hover:underline"
        >
          Add another request
        </button>
      </div>
    );
  }

  return (
    <div className={`bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden ${className}`}>
      <div className="px-8 py-6 border-b border-slate-100 bg-slate-50/50">
        <h3 className="text-xl font-bold text-slate-900">New Job Request</h3>
        <p className="text-slate-500 text-sm mt-1">Fill out the details below to start a new job tracking process.</p>
      </div>
      
      <form onSubmit={handleSubmit} className="p-8 space-y-6">
        {saveError&&<p role="alert" className="text-red-700 break-words">{saveError}</p>}
        <fieldset disabled={saving||!!request.current} className="space-y-6 min-w-0">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Job Title</label>
            <input
              required
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Q4 Brand Identity Refresh"
              className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            />
          </div>
          
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Client</label>
            <select
              required
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all bg-white"
            >
              <option value="">Select a client...</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.company} ({c.name})
                </option>
              ))}
            </select>
            {clients.length === 0 && (
              <p className="text-[10px] text-amber-600 font-medium">No clients found. Please add clients in the Client Management section first.</p>
            )}
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="marketing-reference" className="text-sm font-semibold text-slate-700">Marketing enquiry ID (optional)</label>
          <input id="marketing-reference" value={marketingReference} onChange={e=>setMarketingReference(e.target.value)} maxLength={41}
            placeholder="cust-…" className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl"/>
          <p className="text-xs text-slate-600">Use only after checking the same workspace, customer consent and selected client. One manual claim per enquiry. No automatic Marketing verification or customer transfer.</p>
          <button type="button" disabled={checking||!marketingReference.trim()} onClick={()=>void checkReference()} className="rounded border px-3 py-2 text-xs">Check existing claim</button>
          {lookup?.reference===marketingReference.trim().toLowerCase()&&<p role="status" className="text-xs text-slate-700 break-words">{lookup.message}</p>}

        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Priority Level</label>
            <div className="flex gap-2">
              {(['low', 'medium', 'high'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPriority(p)}
                  className={`flex-1 py-2 px-3 rounded-lg text-sm font-medium border transition-all ${
                    priority === p 
                      ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm' 
                      : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                  }`}
                >
                  {p.charAt(0).toUpperCase() + p.slice(1)}
                </button>
              ))}
            </div>
          </div>
          
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Estimated Budget (Optional)</label>
            <div className="relative">
              <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 font-medium">$</span>
              <input
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
                className="w-full pl-8 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">
              Assigned To
            </label>
            <select
              value={assignedTo}
              onChange={(e) => setAssignedTo(e.target.value)}
              className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all bg-white"
            >
              <option value="">Unassigned</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.name}>
                  {emp.name} ({emp.role})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">
              Due Date
            </label>
            <input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-sm font-semibold text-slate-700">Job Description</label>
            <span className="text-[10px] text-slate-400 uppercase font-bold tracking-widest">Detailed Scope</span>
          </div>
          <textarea
            required
            rows={5}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe the project goals, deliverables, and any specific requirements..."
            className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all resize-none"
          />
        </div>

        </fieldset>
        <div className="pt-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-slate-400 text-xs">
            <AlertCircle className="w-4 h-4" />
            <span>New requests start in the "Incoming Request" stage.</span>
          </div>
          <button
            type="submit" disabled={saving}
            className="flex items-center gap-2 px-8 py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-200 transition-all active:scale-95"
          >
            <Send className="w-4 h-4" />
            {saving?"Saving…":request.current?"Retry exact request":"Submit Request"}
          </button>
        </div>
      </form>
    </div>
  );
}
