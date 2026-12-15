import {installUsbControls} from '/usb.js';
export function openStudio(report){
  report('browser');
  if (!navigator.locks || !navigator.serviceWorker) throw Error('Open Studio in a browser that supports local storage and service workers, over HTTPS or localhost.');
  // Keep ownership for the tab lifetime, but signal startup separately.
  return new Promise((opened,failed)=>{
    navigator.locks.request('poiesis-editor',{ifAvailable:true},async lock=>{
      if(!lock) throw Error('Studio is already open in another tab. Close that tab and retry.');
      await start(report);
      opened();
      await new Promise(()=>{});
    }).catch(failed);
  });
}
async function start(report){
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  if(!navigator.serviceWorker.controller) await new Promise(ok=>navigator.serviceWorker.addEventListener('controllerchange',ok,{once:true}));
  report('engine');
  const worker=new Worker('/worker.js');
  const forward=e=>worker.postMessage(e.data,e.ports);
  navigator.serviceWorker.addEventListener('message',forward);
  try {
    await new Promise((ok,fail)=>{
      worker.onmessage=({data})=>{
        if (data.stage) report(data.stage,data.detail);
        else if (data.ready) openEditor(worker,report).then(ok,fail);
        else if (data.error) fail(Error(data.error));
      };
      worker.onerror=e=>fail(Error(e.message || 'The drawing engine stopped during startup.'));
    });
  } catch(error) {
    navigator.serviceWorker.removeEventListener('message',forward);
    worker.terminate();
    throw error;
  } finally {
    worker.onmessage=null;
    worker.onerror=null;
  }
}
async function openEditor(worker,report){
  report('editor');
  document.body.dataset.browserStudio='true';
  const {studioReady}=await import('/static/app.js');
  installUsbControls(worker);
  report('canvas');
  await studioReady;
  fetch('/api/browser/typeface').then(r=>r.json()).then(face=>{
    document.querySelector('#web-typeface-name').textContent=face.font;
  }).catch(()=>{document.querySelector('#web-typeface-name').textContent='Unavailable';});
}

const fontInput=document.querySelector('#web-typeface');
fontInput.onchange=async()=>{
  const status=document.querySelector('#web-typeface-name');
  const data=new FormData();data.append('file',fontInput.files[0]);
  try {
    const reply=await fetch('/api/browser/typeface',{method:'POST',body:data});
    const result=await reply.json();
    if(!reply.ok)throw Error(result.detail);
    location.reload();
  }catch(error){status.textContent=error.message;fontInput.value='';}
};
