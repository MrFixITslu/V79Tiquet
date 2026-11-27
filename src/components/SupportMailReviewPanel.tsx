import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api";

type Notice = { inbox_id: string; email_id: string; thread_id: string; received_at: string; state: "manual_review" };
type Response = { notices: Notice[]; limit: number; automaticLinking: false };

export function SupportMailReviewPanel({ workspaceId }: { workspaceId: string; key?: string }) {
  const [revision, refresh] = useState(0);
  const [state, setState] = useState<{ data?: Response; message?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    api.get<Response>("/support-mail/review").then(data => {
      if (active) setState(Array.isArray(data.notices) && data.automaticLinking === false
        ? { data } : { message: "Support inbox status could not be verified." });
    }).catch(error => {
      if (active) setState({ message: error instanceof ApiError && error.status === 404
        ? "Support email intake is not enabled for this workspace."
        : "Support review is unavailable. Refresh or sign in again." });
    });
    return () => { active = false; };
  }, [workspaceId, revision]);
  return (
    <section className="mb-4 rounded-xl border border-slate-700 bg-slate-900 p-4 text-slate-100" aria-label="Support email review">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Support email review</h2>
          <p className="mt-1 text-xs text-slate-400">Incoming references only. Verify the sender and ticket before taking action.</p>
        </div>
        <button type="button" onClick={() => refresh(n => n + 1)} className="rounded-lg border border-slate-600 px-3 py-1.5 text-xs">Refresh</button>
      </div>
      <div aria-live="polite" className="mt-3 text-xs">
        {state.message ? <p className="text-amber-300">{state.message}</p>
          : !state.data ? <p>Checking support inbox…</p>
          : state.data.notices.length === 0 ? <p>No pending support references.</p>
          : <>
            <p className="mb-2 text-slate-400">Latest {state.data.notices.length} references (up to {state.data.limit}). Automatic linking is off.</p>
            <div className="max-h-64 overflow-auto">
              {state.data.notices.map(n => <div key={n.inbox_id + ":" + n.email_id} className="border-t border-slate-700 py-2">
                <div className="flex flex-wrap justify-between gap-2"><span className="text-amber-300">Manual review</span><time dateTime={n.received_at}>{new Date(n.received_at).toLocaleString("en-GB", {timeZone: "America/St_Lucia"})} AST</time></div>
                <p className="mt-1 break-all text-slate-300">Email reference: {n.email_id}</p>
                <p className="break-all text-slate-400">Thread reference: {n.thread_id}</p>
              </div>)}
            </div>
          </>}
      </div>
    </section>
  );
}
