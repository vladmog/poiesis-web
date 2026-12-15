importScripts('/runtime/pyodide.js');
const sync=(fs,read)=>new Promise((ok,fail)=>fs.syncfs(read,e=>e?fail(e):ok()));
async function boot(){
  const py=await loadPyodide({indexURL:'/runtime/'});
  await py.loadPackage(['pydantic','shapely','pillow','fonttools','numpy','sqlite3','anyio','httpx']);
  const bytes=async url=>new Uint8Array(await (await fetch(url)).arrayBuffer());
  for(const wheel of await (await fetch('/runtime/pure.json')).json()){
    py.unpackArchive(await bytes('/runtime/'+wheel),'zip',{extractDir:'/studio'});
  }
  py.unpackArchive(await bytes('/studio.zip'),'zip',{extractDir:'/studio'});
  for(const dir of ['projects','profiles']){
    const path='/studio/'+dir;
    py.FS.mkdirTree(path);
    py.FS.mount(py.FS.filesystems.IDBFS,{},path);
  }
  await sync(py.FS,true);
  await py.runPythonAsync(await (await fetch('/bridge.py')).text());
  await sync(py.FS,false);
  return py;
}
const ready=boot();
ready.then(()=>postMessage({ready:true}),err=>postMessage({error:String(err)}));
let tail=Promise.resolve();
onmessage=({data,ports:[port]})=>{
  tail=tail.then(async()=>{
    try{
      const py=await ready;
      const args=py.toPy([data.method,data.url,data.headers,new Uint8Array(data.body)]);
      py.globals.set('browser_args',args); args.destroy();
      const reply=await py.runPythonAsync('await request(browser_args[0],browser_args[1],browser_args[2],bytes(browser_args[3]))');
      const [status,headers,body]=reply.toJs({dict_converter:Object.fromEntries});reply.destroy();
      if(!['GET','HEAD'].includes(data.method)) await sync(py.FS,false);
      port.postMessage({status,headers,body});
    }catch(err){port.postMessage({status:500,headers:{'content-type':'application/json'},body:JSON.stringify({detail:String(err)})});}
  });
};
