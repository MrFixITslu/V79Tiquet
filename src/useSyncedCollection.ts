import { useCallback, useEffect, useRef, useState } from "react";
import { api, getApiScope } from "./api";

type Row = Record<string, any> & { id: string };

/**
 * Keeps a React state array in sync with a REST collection endpoint, without
 * requiring every child component to be rewritten. Child components already
 * call setX(fullNewArray) with the whole next array computed locally (this
 * was the existing localStorage-era pattern) — this hook just diffs that
 * against what the server last returned and fires the matching create /
 * update / delete calls, then reconciles from the server response.
 */
export function useSyncedCollection<T extends Row>(endpoint: string, enabled: boolean) {
  const generation=getApiScope();
  const scope=enabled?generation:null;
  const [view,setView]=useState<{scope:number|null;items:T[];loading:boolean;error:string|null}>({scope:null,items:[],loading:true,error:null});
  const stateRef=useRef<{scope:number|null;items:T[];revision:number;chain:Promise<void>}>({scope:null,items:[],revision:0,chain:Promise.resolve()});
  if(stateRef.current.scope!==scope)stateRef.current={scope,items:[],revision:0,chain:Promise.resolve()};
  const state=stateRef.current;
  const current=()=>enabled&&scope!==null&&getApiScope()===scope&&stateRef.current===state;
  const ensureCurrent=()=>{if(!current())throw Error("Workspace changed; queued mutation cancelled");};
  const publish=(items:T[],loading=false,error:string|null=null)=>{
    if(!current())return;
    state.items=items;setView({scope,items,loading,error});
  };
  const reload=useCallback(async()=>{
    if(!current())return;
    const revision=state.revision;
    const task=state.chain.catch(()=>{}).then(async()=>{
      if(!current()||revision!==state.revision)return;
      setView({scope,items:state.items,loading:true,error:null});
      try{
        const data=await api.get<T[]>(endpoint);
        if(current()&&revision===state.revision)publish(data);
      }catch(e:any){
        if(current()&&revision===state.revision)publish(state.items,false,e.message||"Failed to load data");
      }
    });
    state.chain=task;await task;
  },[endpoint,scope,state]);
  useEffect(()=>{if(enabled)void reload();else setView({scope:null,items:[],loading:false,error:null});},[enabled,reload]);
  const setItems=useCallback((updater:T[]|((prev:T[])=>T[]))=>{
    if(!current())return;
    const before=state.items,next=typeof updater==="function"?updater(before):updater;
    const revision=++state.revision;
    publish(next);
    state.chain=state.chain.catch(()=>{}).then(async()=>{
      if(!current())return;
      try{
        await syncDiff<T>(endpoint,before,next,reconciled=>{
          if(current()&&state.revision===revision)publish(reconciled);
        },ensureCurrent);
      }catch(e:any){
        if(current()&&state.revision===revision)publish(state.items,false,e.message||"Changes require reconciliation");
      }
    });
  },[endpoint,scope,state]);
  return {items:view.scope===scope&&enabled?view.items:[],setItems,loading:enabled&&(view.scope!==scope||view.loading),error:view.scope===scope?view.error:null,reload};
}

async function syncDiff<T extends Row>(
  endpoint: string,
  prev: T[],
  next: T[],
  onReconciled: (items: T[]) => void,
  ensureCurrent: () => void
) {
  const prevIds = new Set(prev.map((p) => p.id));
  const nextIds = new Set(next.map((n) => n.id));
  let didFail = false;

  for (const p of prev) {
    ensureCurrent();
    if (!nextIds.has(p.id)) {
      try {
        ensureCurrent();
        await api.del(`${endpoint}/${p.id}`);
      } catch (e) {
        console.error(`Failed to delete ${endpoint}/${p.id}`, e);
        didFail = true;
      }
    }
  }

  const created: Record<string, T> = {};
  for (const n of next) {
    ensureCurrent();
    if (!prevIds.has(n.id)) {
      try {
        ensureCurrent();
        created[n.id] = await api.post<T>(endpoint, n);
      } catch (e) {
        console.error(`Failed to create in ${endpoint}`, e);
        didFail = true;
      }
    }
  }

  for (const n of next) {
    ensureCurrent();
    if (prevIds.has(n.id)) {
      const before = prev.find((p) => p.id === n.id);
      if (before && JSON.stringify(before) !== JSON.stringify(n)) {
        try {
          ensureCurrent();
          await api.put(`${endpoint}/${n.id}`, n);
        } catch (e) {
          console.error(`Failed to update ${endpoint}/${n.id}`, e);
          didFail = true;
        }
      }
    }
  }

  // Reconcile ids the server assigned differently than the client-generated
  // optimistic id (shouldn't normally happen since creates pass the client
  // id through, but this keeps state honest if it ever does).
  if (Object.keys(created).length > 0) {
    const reconciled = next.map((n) => (created[n.id] ? { ...n, ...created[n.id] } : n));
    onReconciled(reconciled);
  }

  if (didFail) {
    console.warn(`Some changes to ${endpoint} failed to sync with the server. Reloading canonical state.`);
    try {
      ensureCurrent();
      const canonical = await api.get<T[]>(endpoint);
      onReconciled(canonical);
    } catch (reloadError) {
      console.error(`Failed to reload canonical state for ${endpoint}`, reloadError);
    }
  }
}
