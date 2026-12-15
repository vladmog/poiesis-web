import {installUsbControls} from '/usb.js';
const banner=document.body.appendChild(document.createElement('p'));
banner.style='position:fixed;inset:20% 10% auto;padding:1rem;background:#222;color:white;z-index:99999;white-space:pre-wrap';
banner.textContent='Opening Studio on this device…';
async function openStudio(){
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  if(!navigator.serviceWorker.controller) await new Promise(ok=>navigator.serviceWorker.addEventListener('controllerchange',ok,{once:true}));
  const worker=new Worker('/worker.js');
  navigator.serviceWorker.addEventListener('message',e=>worker.postMessage(e.data,e.ports));
  await new Promise((ok,fail)=>{
    worker.onmessage=e=>e.data.ready?ok():fail(Error(e.data.error));
    worker.onerror=e=>fail(Error(e.message));
  });
  document.body.dataset.browserStudio='true';
  await import('/static/app.js');
  banner.remove();
  installUsbControls(worker);
  const face=await (await fetch('/api/browser/typeface')).json();
  document.querySelector('#web-typeface-name').textContent=face.font;
}
navigator.locks.request('poiesis-editor',{ifAvailable:true},async lock=>{
  if(!lock) throw Error('Studio is already open in another tab. Use that tab or close it and reload.');
  await openStudio();
  await new Promise(()=>{});
}).catch(e=>banner.textContent='Could not open Studio. '+e.message);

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
