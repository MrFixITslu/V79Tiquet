import {useEffect,useRef} from 'react';
const unsaved=new Map<symbol,boolean>();
export function mayLeaveDrafts(){
 if([...unsaved.values()].some(Boolean)){window.alert('A save is in progress. Wait for the server result before leaving.');return false;}
 return !unsaved.size||window.confirm('You have unsaved changes. Discard them and leave?');
}
export function useUnsavedDraft(dirty:boolean,busy=false){
 const key=useRef(Symbol('draft'));
 useEffect(()=>{
  if(dirty||busy)unsaved.set(key.current,busy);else unsaved.delete(key.current);
  const before=(event:BeforeUnloadEvent)=>{if(dirty||busy){event.preventDefault();event.returnValue='';}};
  window.addEventListener('beforeunload',before);
  const id=key.current;
  return()=>{unsaved.delete(id);window.removeEventListener('beforeunload',before);};
 },[dirty,busy]);
 return ()=>unsaved.delete(key.current);
}
