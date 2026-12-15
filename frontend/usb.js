import {EbbPort} from '/usb/serial.mjs';
import {plot} from '/usb/motion.mjs';
import {flush as savePhotos} from '/static/js/photos.js';
import {flush as saveEffects} from '/static/js/effects.js';

export function installUsbControls() {
  const byId=id=>document.getElementById(id);
  const panel=document.createElement('section');
  panel.id='browser-plot-panel';
  panel.className='block';
  panel.innerHTML=`<div class="block-head"><span class="sub">AxiDraw</span><span class="hr"></span></div>
    <div class="row"><span class="chip" id="usb-state">Disconnected</span><button id="usb-connect">Connect AxiDraw</button></div>
    <p class="hint">Start with the carriage at home. Check the model in Settings before plotting.</p>
    <p class="mono" id="usb-progress" aria-live="off"></p>
    <output id="usb-status" aria-live="polite"></output>`;
  byId('plot-preflight').before(panel);
  const actions=document.createElement('div');
  actions.id='usb-actions';
  actions.innerHTML=`<button id="usb-start" class="solid wide">Plot all</button><button id="usb-pause">Pause</button><button id="usb-stop" class="danger">Stop</button>`;
  byId('plot-actions').after(actions);
  let device=null, run=null, busy=false;
  function status(message){byId('usb-status').textContent=message;}
  function render(){
    if(run && actions.parentNode!==document.body) document.body.append(actions);
    if(!run && actions.parentNode===document.body) byId('plot-actions').after(actions);
    actions.toggleAttribute('data-running',!!run);
    byId('usb-pause').hidden=byId('usb-stop').hidden=!run;
    byId('usb-start').hidden=!!run;
    byId('usb-state').textContent=device?'Connected':'Disconnected';
    byId('usb-connect').disabled=busy||!!run||!navigator.serial;
    byId('usb-connect').textContent=device?'Disconnect':'Connect AxiDraw';
    byId('usb-start').disabled=!device||busy||!!run;
    byId('usb-pause').textContent=run?.paused?'Resume':'Pause';
    byId('usb-pause').disabled=!!run?.stop;
    byId('usb-stop').disabled=!!run?.stop;
  }
  async function closeDevice(){
    const previous=device;
    device=null;
    if(previous){previous.onclose=null;await previous.close();}
  }
  async function connect(){
    if(busy||run)return;
    busy=true;render();
    try {
      if(device){await closeDevice();status('Disconnected.');}
      else {
        device=await EbbPort.connect(navigator.serial);
        device.onclose=()=>{
          if(run)run.stop=true;
          closeDevice().catch(()=>{});status('USB disconnected.');render();
        };
        status('AxiDraw connected.');
      }
    }catch(e){status(e.name==='NotFoundError'?'Connection canceled.':e.message);}
    finally{busy=false;render();}
  }
  byId('usb-connect').onclick=connect;
  byId('btn-connect').addEventListener('click',e=>{
    e.stopImmediatePropagation();
    if(document.body.dataset.workspace!=='plot')byId('btn-review-plot').click();
    if(!device)connect();
  },true);
  byId('usb-start').onclick=async()=>{
    if(!device||busy||run)return;
    busy=true;render();
    try{
      if((await Promise.all([savePhotos(),saveEffects()])).includes(false))return;
      const response=await fetch('/api/plan',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scope:'all',canvas:false,estimate:false})});
      const job=await response.json();
      if(!response.ok||!job.polylines?.length)throw Error(job.detail||'No strokes are within plotter travel.');
      const config=await fetch('/api/settings');
      if(!config.ok)throw Error('Could not read the plotter settings.');
      const settings=await config.json();
      if(settings.travel.some((v,i)=>v!==job.travel[i]))throw Error('Plotter travel changed. Review the drawing and try again.');
      // Preserve intentional lifts at travel clipping and artwork boundaries.
      const breaks=new Set(job.pen_lift_before);
      let nextPiece=0;
      for(const piece of job.pieces){
        breaks.add(nextPiece);
        nextPiece+=piece.plot_path_count;
      }
      const paths=job.polylines.map(path=>path.map(([x,y])=>[x*25.4,y*25.4]));
      const bed=job.travel.map(inches=>inches*25.4);
      if(!device)throw Error('Reconnect the plotter.');
      run={paused:false,stop:false};render();
      byId('usb-progress').textContent='Starting plot…';
      const started=performance.now();
      let last=0;
      await plot(paths,device,run,(x,y)=>{
        if(performance.now()-last<150||run.paused)return;
        last=performance.now();
        byId('usb-progress').textContent=`${Math.floor((performance.now()-started)/1000)} s · X ${x.toFixed(1)} mm · Y ${y.toFixed(1)} mm`;
      },undefined,bed,{...settings,strict_order:job.strict_order,breaks});
      status('Plot complete. Carriage at home. Motors released.');
    }catch(e){
      if(run&&device){
        for(const cmd of ['SP,1,250','EM,0,0']){
          try{await device.command(cmd);}catch{}
        }
        await closeDevice().catch(()=>{});
      }
      status(e.message);
    }finally{byId('usb-progress').textContent='';run=null;busy=false;render();}
  };
  function pause(value){
    if(!run||run.stop)return;
    run.paused=value;
    byId('usb-progress').textContent=value?'Pausing at the next movement boundary.':'Resuming…';
    render();
  }
  byId('usb-pause').onclick=()=>pause(!run.paused);
  byId('usb-stop').onclick=()=>{
    run.stop=true;byId('usb-progress').textContent='Stopping…';render();
  };

  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause(true);});
  window.addEventListener('beforeunload',e=>{if(run){e.preventDefault();e.returnValue='';}});
  if(!navigator.serial)status('Open this site in desktop Chrome to connect over USB.');
  render();
}
