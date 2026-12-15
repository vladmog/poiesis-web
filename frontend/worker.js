const report=(stage,detail='')=>postMessage({stage,detail});
const sync=(fs,read)=>new Promise((ok,fail)=>fs.syncfs(read,e=>e?fail(e):ok()));
async function boot(){
  let stage='engine', files=0;
  const mark=next=>{stage=next; report(stage);};
  // Resource completion is useful even when the browser serves a cached file.
  let observer;
  if (typeof PerformanceObserver!=='undefined' && PerformanceObserver.supportedEntryTypes?.includes('resource')) {
    const runtime=new URL('/runtime/',location.href).href;
    observer=new PerformanceObserver(list=>{
      const loaded=list.getEntries().filter(entry=>entry.name.startsWith(runtime)).length;
      if (loaded) {
        files+=loaded;
        report(stage,files+(files===1?' runtime file loaded':' runtime files loaded'));
      }
    });
    observer.observe({entryTypes:['resource']});
  }
  importScripts('/runtime/pyodide.js');
  const py=await loadPyodide({indexURL:'/runtime/'});
  mark('tools');
  await py.loadPackage(['pydantic','shapely','pillow','pillow-heif','fonttools','numpy','sqlite3','anyio','httpx']);
  const {describeMotion}=await import('/usb/motion.mjs');
  py.registerJsModule('browser_planner',{describe:(paths,settings,replay)=>
    describeMotion(paths.toJs(),settings.toJs({dict_converter:Object.fromEntries}),replay)});
  async function checkedFetch(url){
    const response=await fetch(url);
    if(!response.ok) throw Error('Could not load '+url.split('/').pop()+' (HTTP '+response.status+').');
    return response;
  }
  const bytes=async url=>new Uint8Array(await (await checkedFetch(url)).arrayBuffer());
  for(const wheel of await (await checkedFetch('/runtime/pure.json')).json()){
    py.unpackArchive(await bytes('/runtime/'+wheel),'zip',{extractDir:'/studio'});
  }
  py.unpackArchive(await bytes('/studio.zip'),'zip',{extractDir:'/studio'});
  observer?.disconnect();
  mark('storage');
  for(const dir of ['projects','profiles']){
    const path='/studio/'+dir;
    py.FS.mkdirTree(path);
    py.FS.mount(py.FS.filesystems.IDBFS,{},path);
  }
  await sync(py.FS,true);
  mark('studio');
  await py.runPythonAsync(await (await checkedFetch('/bridge.py')).text());
  await sync(py.FS,false);
  return py;
}
const ready=boot();
ready.then(()=>postMessage({ready:true}),err=>postMessage({error:String(err)}));
// API calls and hardware completions share a queue. A caller cannot capture
// a position until every earlier jog is acknowledged by the actual device.
function sendOrders(orders) {
  return new Promise((resolve,reject)=>{
    const channel=new MessageChannel();
    channel.port1.onmessage=({data})=>{
      channel.port1.close();
      data.error ? reject(Object.assign(Error(data.error),{hardware:true})) : resolve();
    };
    postMessage({orders},[channel.port2]);
  });
}

let tail=Promise.resolve();
onmessage=({data,ports:[port]})=>{
  tail=tail.then(async()=>{
    const py=await ready;
    try {
      if(data.event){
        py.globals.set('event_data',JSON.stringify(data));
        if(data.event==='motorPower'){
          py.runPython('event=json.loads(event_data); device.motor_power(event["id"],event["enabled"])');
          return;
        }
        if(data.event==='progress'){
          py.runPython('event=json.loads(event_data); device.progress(event["id"],event["position"],event["down"])');
          return;
        }
        py.runPython(data.event==='finished'
          ? 'event=json.loads(event_data); device.finish(event["id"],event.get("error",""),event.get("stopped",False))'
          : data.event==='pause' ? 'event=json.loads(event_data); device.pause_clock(event["id"],event["paused"])'
          : 'device.transport_error("USB disconnected. Reconnect at home.")');
        await sync(py.FS,false);
        return;
      }
      const args=py.toPy([data.method,data.url,data.headers,new Uint8Array(data.body)]);
      py.globals.set('browser_args',args); args.destroy();
      const reply=await py.runPythonAsync('await request(browser_args[0],browser_args[1],browser_args[2],bytes(browser_args[3]))');
      const [status,headers,body]=reply.toJs({dict_converter:Object.fromEntries});reply.destroy();
      const orders=JSON.parse(py.runPython('drain_orders(device)'));
      if(orders.length){
        // Persist the tiled run intent before the first physical movement.
        if(orders.some(o=>o.action==='run'))await sync(py.FS,false);
        await sendOrders(orders);
      }
      // Tiled simulation completion can update the journal during a status read.
      if(!['GET','HEAD'].includes(data.method) || py.runPython('device.journal_dirty')){
        await sync(py.FS,false);
        py.runPython('device.journal_dirty=False');
      }
      port.postMessage({status,headers,body});
    }catch(err){
      const pending=JSON.parse(py.runPython('drain_orders(device)'));
      if(!port || pending.length || err.hardware)py.runPython('device.transport_error("USB command failed. Reconnect at home.")');
      await sync(py.FS,false);
      port?.postMessage({status:500,headers:{'content-type':'application/json'},body:JSON.stringify({detail:String(err)})});
    }
  }).catch(error=>console.error(error));
};
