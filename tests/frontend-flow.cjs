const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{const browser=await chromium.launch({channel:'chrome'});try{
const ctx=await browser.newContext(),page=await ctx.newPage();
const external=[];ctx.on('request',r=>{if(/^http/.test(r.url())&&new URL(r.url()).origin!==new URL(process.env.STUDIO_TEST_URL || 'http://localhost:8730').origin)external.push(r.url())});
await page.goto(process.env.STUDIO_TEST_URL || 'http://localhost:8730');await page.waitForSelector('body[data-ready="true"]');
const before=await page.evaluate(async()=>{
 async function call(url,method='GET',body){
 const opts=body instanceof FormData?{body}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)};
 const r=await fetch(url,{method,...opts});if(!r.ok)throw Error(url+' '+await r.text());return r.json();}
 const {project}=await call('/api/project');
 const paper=await call('/api/areas/draw','POST',{kind:'paper',name:'Test',start:[0,0],end:[1,1]});
 const id=paper.project.selected_area;
 const graph={nodes:[{id:'pad',kind:'xy',settings:{x:.25,y:.75}},{id:'out',kind:'readout'}],wires:[{source:'pad',target:'out',port:'value',outlet:'y'}]};
 const preview=await call('/api/projects/'+project.slug+'/visual-graph/preview','POST',graph);
 if(preview.readouts.out!=='0.75')throw Error('Graph readout mismatch');

 await call('/api/areas/'+id+'/corners','PUT',{corners:{tl:[0,0],tr:[1,0],br:[1,1],bl:[0,1]}});
 const canvas=document.createElement('canvas');canvas.width=canvas.height=20;const c=canvas.getContext('2d');c.fillRect(0,0,10,20);
 const f=new FormData();f.append('file',await new Promise(ok=>canvas.toBlob(ok)),'face.png');f.append('area',id);
 const pr=await call('/api/artwork/photo/upload','POST',f);
 await call('/api/artwork/'+pr.artworks[0].id+'/photo','PUT',{style:'spiral'});
 const result=await call('/api/plan','POST',{estimate:false});return result.polylines;
});assert(before.length>0);
await page.reload();await page.waitForSelector('body[data-ready="true"]');
const after=await page.evaluate(async()=>await(await fetch('/api/plan',{method:'POST',headers:{'content-type':'application/json'},body:'{"estimate":false}'})).json());
assert.deepEqual(after.polylines,before);
await page.evaluate(()=>{
  const commands=window.usbCommands=[];
  let rx;
  const port={open:async()=>{},close:async()=>{},
    readable:new ReadableStream({start(controller){rx=controller;}}),
    writable:new WritableStream({write(bytes){
      const command=new TextDecoder().decode(bytes).trim();
      commands.push(command);
      const reply=command==='V'?'EBB Firmware Version 2.4.0':command.startsWith('PI,')?'PI,1':command==='QB'?'0\r\nOK':command==='QM'?'QM,0,0,0,0':'OK';
      rx.enqueue(new TextEncoder().encode(reply+'\r\n'));
    }})};
  Object.defineProperty(navigator.serial,'requestPort',{value:async()=>port});
});
await page.evaluate(async()=>{
 const response=await fetch('/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({speed_pendown:37,speed_penup:66,pen_pos_up:70,pen_rate_lower:40})});
 if(!response.ok)throw Error(await response.text());
});
await page.click('#btn-review-plot');
await page.click('#usb-connect');
await page.click('#btn-plot');
await page.waitForFunction(()=>usbCommands.some(command=>command.startsWith('SM,')));
await page.click('#usb-pause');
await page.waitForFunction(()=>usbCommands.filter(c=>c.startsWith('EM,')).at(-1)==='EM,0,0');
const moveCount=()=>page.evaluate(()=>usbCommands.filter(command=>command.startsWith('SM,')).length);
const paused=await moveCount();await page.waitForTimeout(300);assert.equal(await moveCount(),paused);
await page.click('#usb-pause');
await page.waitForFunction(n=>usbCommands.filter(c=>c.startsWith('SM,')).length>n,paused);
assert(await page.evaluate(()=>usbCommands.filter(c=>c.startsWith('EM,')).at(-1)==='EM,1,1'));
await page.click('#btn-stop-global');
await page.waitForFunction(()=>usbCommands.at(-1)==='EM,0,0'&&document.querySelector('#usb-pause').hidden);
const setup=await page.evaluate(()=>usbCommands.filter(c=>c.startsWith('SC,')));
assert(setup.includes('SC,4,22438'));assert(setup.includes('SC,12,863'));
assert.equal(ctx.pages().length,1);
assert.deepEqual(external,[]);
console.log('Studio plotted the saved drawing in one tab, paused, resumed, stopped and released the simulated motors.');
}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1})
