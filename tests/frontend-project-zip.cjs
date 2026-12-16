// Run against a disposable mock Studio and a separately served static build.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'poiesis-transfer-'));
async function menu(p){
  if(await p.locator('#project-export').isVisible())return;
  if(await p.locator('#btn-objects').getAttribute('aria-expanded')==='false')await p.click('#btn-objects');
  await p.click('#btn-project');
}
async function save(p,file){
  await menu(p);
  const result=p.waitForEvent('download');
  await p.click('#project-export');
  await (await result).saveAs(file);
}
async function load(p,file,choice){
  await menu(p);
  const ready=p.waitForResponse(r=>r.url().endsWith('/api/projects/import'));
  await p.setInputFiles('#project-zip',file);
  let response=await ready;
  if(choice){
    assert.equal(response.status(),409);
    await p.waitForSelector('#modal.show');
    if(choice==='cancel'){
      await p.click('#modal-cancel');
      await p.waitForFunction(()=>!document.querySelector('#project-import').disabled);
      return;
    }
    const next=p.waitForResponse(r=>r.url().endsWith('/api/projects/import'));
    await p.click('#modal-'+choice);
    response=await next;
  }
  if(!response.ok())throw Error(await response.text());
  await p.waitForSelector('#project-import',{state:'hidden'});
}
const current=p=>p.evaluate(async()=> (await fetch('/api/project')).json());
async function paths(p){
  return p.evaluate(async()=> (await (await fetch('/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"estimate":false}'})).json()).polylines);
}
(async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try{
  const [server,web]=await Promise.all([18761,18762].map(async port=>{
    const p=await browser.newPage({viewport:{width:1100,height:820}});
    p.setDefaultTimeout(15000);
    p.on('pageerror',e=>console.error(e.message));
    await p.goto('http://127.0.0.1:'+port);
    await p.waitForSelector('body[data-ready="true"]',{timeout:60000});
    await p.click('#btn-settings');
    await p.waitForFunction(()=>document.querySelector('#settings-version').textContent.includes('Version'));
    console.log(port,await p.innerText('#settings-version'));
    await p.keyboard.press('Escape');
    return p;
  }));
  await server.evaluate(async()=>{
   async function call(url,method,body){
    const opts=body instanceof FormData?{body}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)};
    const r=await fetch(url,{method,...opts});if(!r.ok)throw Error(url+' '+await r.text());return r.json();}
   await call('/api/projects/new','POST',{name:'Transfer',starter_paper:false});
   const paper=await call('/api/areas/draw','POST',{kind:'paper',name:'Test',start:[0,0],end:[1,1]});
   const id=paper.project.selected_area;
   const canvas=document.createElement('canvas');canvas.width=canvas.height=20;const c=canvas.getContext('2d');c.fillStyle='white';c.fillRect(0,0,20,20);c.fillStyle='black';c.fillRect(0,0,10,20);
   const f=new FormData();f.append('file',await new Promise(ok=>canvas.toBlob(ok)),'face.png');f.append('area',id);
   const pr=await call('/api/artwork/photo/upload','POST',f);
   await call('/api/artwork/'+pr.artworks[0].id+'/photo','PUT',{style:'spiral',polarity:'light_on_dark'});
  });
  async function reload(p){await p.reload();await p.waitForSelector('body[data-ready="true"]',{timeout:60000});}
  await reload(server);
  const a=path.join(temp,'studio.zip'),b=path.join(temp,'web.zip');
  const expected=await paths(server); assert(expected.length);
  await save(server,a);await load(web,a);await reload(web);
  const actual=await paths(web);
  assert.equal(actual.flat().length,expected.flat().length);
  console.log('Studio → Web',actual.flat().length);
  await save(web,b);
  await web.evaluate(async()=>{
    const {artworks}=await (await fetch('/api/project')).json();
    const r=await fetch('/api/artwork/'+artworks[0].id+'/photo',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:'waves'})});
    if(!r.ok) throw Error(await r.text());
  });
  const changed=await paths(web);
  assert.notDeepEqual(changed,actual);
  await load(web,b,'cancel');
  assert.deepEqual(await paths(web),changed);
  assert.equal((await current(web)).project.name,'Transfer');
  await load(web,b,'ok');assert.equal((await current(web)).project.name,'Transfer (2)');
  await load(web,b,'alternative');await reload(web);
  assert.equal((await current(web)).project.name,'Transfer');
  assert.deepEqual(await paths(web),actual);
  console.log('Web → Web');
  await load(server,b,'alternative');
  assert.deepEqual(await paths(server),expected);
  console.log('Web → Studio');
  await load(server,a,'ok');assert.equal((await current(server)).project.name,'Transfer (2)');
  assert.deepEqual(await paths(server),expected);
  console.log('Studio → Studio');
 }finally{await browser.close();fs.rmSync(temp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
