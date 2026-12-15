import {EbbPort} from '/usb/serial.mjs';
import {plotInBrowser} from '/usb/browser-motion.mjs';
import {jog,motionSettings,sleep} from '/usb/motion.mjs';
import {$,api,guard,confirmBox,toast} from '/static/js/api.js';
import {state,setState,subscribe} from '/static/js/store.js';

export function installUsbControls(worker) {
  let device=null, run=null, connecting=false, profile, down=false;
  const panel=document.createElement('section');
  panel.id='browser-plot-panel';
  panel.innerHTML='<div class="row"><button id="usb-connect">Connect AxiDraw</button><button id="usb-simulator">Connect simulator</button></div><p class="hint">Park the carriage at home before connecting. Motors release between moves. If you move the carriage by hand, return it home and choose Confirm carriage at home.</p>';
  $('plot-preflight').before(panel);
  const pause=document.createElement('button');
  pause.id='usb-pause';pause.textContent='Pause';pause.hidden=true;
  $('btn-stop-global').before(pause);
  pause.onclick=()=>{
    if(!run || run.stop)return;
    run.paused=!run.paused;
    pause.textContent=run.paused?'Resume':'Pause';
    worker.postMessage({event:'pause',id:run.id,paused:run.paused});
  };
  function render(){
    panel.hidden=!!state.status?.connected;
    $('usb-connect').disabled=connecting || !navigator.serial;
    $('usb-simulator').disabled=connecting;
    pause.hidden=!run;
    if(!run)pause.textContent='Pause';
  }
  async function closePort(){
    const old=device;
    device=null;
    if(old){old.onclose=null;await old.close();}
  }
  async function connect(target){
    if(connecting || run)return;
    connecting=true;render();
    try{
      if(target==='plotter'){
        if(!navigator.serial)throw Error('Use desktop Chrome to connect over USB.');
        device=await EbbPort.connect(navigator.serial);
        device.onclose=()=>{
          if(run)run.stop=true;
          worker.postMessage({event:'lost'});
          closePort().catch(()=>{});
          toast('USB disconnected. Reconnect with the carriage at home.',true);
        };
      }
      const status=await api('/api/connect','POST',{target});
      setState({status});
    }catch(error){
      if(target==='plotter')await closePort();
      if(error.name!=='NotFoundError')throw error;
    }finally{connecting=false;render();}
  }
  $('usb-connect').onclick=()=>guard(()=>connect('plotter'));
  $('usb-simulator').onclick=()=>guard(()=>connect('simulator'));
  $('btn-connect').onclick=()=>guard(async()=>{
    if(state.status?.connected){
      setState({status:await api('/api/disconnect','POST')});return;
    }
    const choice=await confirmBox('Connect to…','Park the carriage at home before connecting an AxiDraw.',
      {ok:'Simulator',alternative:'AxiDraw'});
    if(choice)await connect(choice==='alternative'?'plotter':'simulator');
  });

  async function raiseAndRelease(port){
    if(!port)return;
    if(profile){
      await port.command(profile.penCommand(false)).catch(()=>{});
      await sleep(profile.penTimes[0]);
    }
    await port.command('EM,0,0').catch(()=>{});
  }
  async function execute(order){
    if(!device)throw Error('Connect the AxiDraw over USB first.');
    switch(order.action){
      case 'configure':
        profile=motionSettings(order.settings);
        for(const cmd of profile.setup)await device.command(cmd);
        break;
      case 'motors':
        if(order.on)await device.command('EM,1,1');else await device.releaseMotors();
        break;
      case 'dwell': await sleep(order.ms);break;
      case 'pen':
        await device.command(profile.penCommand(order.down));
        await sleep(profile.penTimes[Number(order.down)]);
        down=order.down;
        break;
      case 'move': {
        const path=[order.start,order.end].map(point=>point.map(v=>v*25.4));
        await jog(path,device,profile,down);
        break;
      }
      case 'run': {
        if(run)throw Error('A plot is already running.');
        const port=device;
        const controls=run={id:order.id,paused:false,stop:false,
          onMotorPower:enabled=>worker.postMessage({event:'motorPower',id:order.id,enabled})};
        render();
        let error='';
        let lastUpdate=0;
        plotInBrowser(order.paths,port,controls,(x,y,down)=>{
          if(performance.now()-lastUpdate<250)return;
          lastUpdate=performance.now();
          worker.postMessage({event:'progress',id:order.id,position:[x/25.4,y/25.4],down});
        },order.bed,order.settings)
          .then(()=>{down=false;})
          .catch(async err=>{error=err.message;await raiseAndRelease(port);})
          .finally(()=>{
            worker.postMessage({event:'finished',id:order.id,error,stopped:controls.stop});
            run=null;render();
            if(error)toast(error,true);
          });
        break;
      }
      case 'stop': if(run?.id===order.id)run.stop=true;break;
      case 'disconnect': await closePort();break;
      default: throw Error('Unknown machine command.');
    }
  }
  worker.addEventListener('message',async({data,ports:[reply]})=>{
    if(!data.orders)return;
    try{
      for(const order of data.orders)await execute(order);
      reply.postMessage({});
    }catch(error){
      if(run)run.stop=true;
      await raiseAndRelease(device);
      await closePort().catch(()=>{});
      reply.postMessage({error:error.message});
    }finally{reply.close();}
  });
  window.addEventListener('beforeunload',e=>{if(run){e.preventDefault();e.returnValue='';}});
  subscribe(render);render();
}
