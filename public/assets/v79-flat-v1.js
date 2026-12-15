/* Native appearance only: no duplicate review bar. */
(()=>{'use strict';
 const h=document.documentElement,app=h.dataset.v79App;
 h.dataset.v79Design='flat-v1';
 let icon=null, current='', busy=false;
 const key='v79-ffpro-appearance';
 const read=()=>{if(app==='tiquet'){const root=document.querySelector('.v79-tiquet-app[data-theme]');if(root)return root.dataset.theme;try{return localStorage.getItem('v79-tiquet-theme')==='dark'?'dark':'light'}catch{return 'light'}}try{return (localStorage.getItem(key)||localStorage.getItem('v79-staging-design-appearance'))==='dark'?'dark':'light'}catch{return 'light'}};
 const sun='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>';
 const moon='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 14.3A8.7 8.7 0 0 1 9.7 3.5a8.7 8.7 0 1 0 10.8 10.8Z"/></svg>';
 let memory=null;
 function sync(){
  document.querySelectorAll('.ds-reviewbar').forEach(x=>x.remove());
  const t=app==='ffpro'&&memory?memory:read();
  if(h.dataset.v79Appearance!==t)h.dataset.v79Appearance=t;
  if(app!=='ffpro')return;
  const header=document.querySelector('header:has(nav[aria-label="FFPRO workspace"])');
  if(!header)return;
  const target=header.firstElementChild?.lastElementChild||header;
  if(!icon){icon=document.createElement('button');icon.type='button';icon.className='v79-appearance-toggle';icon.addEventListener('click',()=>{memory=(h.dataset.v79Appearance==='dark'?'light':'dark');try{localStorage.setItem(key,memory)}catch{}sync()});}
  if(icon.parentElement!==target)target.append(icon);
  if(current!==t||!icon.firstChild){current=t;icon.innerHTML=t==='dark'?sun:moon;icon.setAttribute('aria-label',t==='dark'?'Switch to light mode':'Switch to dark mode');icon.title=icon.getAttribute('aria-label');}
 }
 function schedule(){if(busy)return;busy=true;queueMicrotask(()=>{busy=false;sync()})}
 if(app==='tiquet'){try{localStorage.removeItem('v79-staging-design-appearance')}catch{}}
 new MutationObserver(schedule).observe(h,{childList:true,subtree:true,attributes:true,attributeFilter:['data-theme']});
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',sync,{once:true});else sync();
 window.addEventListener('storage',()=>{memory=null;schedule()});
})();
