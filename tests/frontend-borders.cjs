// Use only a disposable local simulator or local static build.
const assert=require('node:assert/strict'),fs=require('node:fs');
const {chromium,webkit}=require(process.env.POIESIS_PLAYWRIGHT || 'playwright');
const port=Number(process.env.POIESIS_TEST_PORT||18990);
assert(port>18000);
const engine=process.env.WEBKIT?webkit:chromium;
(async()=>{
 const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
 const page=await browser.newPage({viewport:{width:1240,height:840}});
 try{
  page.setDefaultTimeout(9000);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.log(e.message)});
  const ready=()=>page.waitForSelector('body[data-ready=true]',{timeout:70000});
  await page.goto('http://127.0.0.1:'+port);
  await ready();
  await page.evaluate(async()=>{
    async function post(path,body){
      const r=await fetch('/api/'+path,{method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json'}});
      if(!r.ok)throw Error(await r.text());
      return r.json();
    }
    const d=await post('projects/new',{name:'Borders '+Date.now()});
    const url='projects/'+d.project.slug+'/composition';
    const {revision}=await (await fetch('/api/'+url)).json();
    for(const style of ['line','double','solid','heart','vine','deco','film','ribbon','pearls','scroll']){
      const body={base_revision:revision,areas:[{key:'strip',rect:{x:1,y:1,width:2.5,height:6,unit:'in'}}],
        elements:[{key:'frame',parent:'strip',source:{type:'program',generator:'borders',params:{style,thickness:4}}}]};
      const preview=await post(url+'/preview',body);
      if(!preview.plan.pieces[0]?.polylines?.length)throw Error('No strokes for '+style);
      if(style==='scroll')await post(url+'/apply',body);
    }
  });
  await page.reload();await ready();
  await page.waitForSelector('#preview .art-stroke');
  assert.equal(await page.evaluate(async()=> (await (await fetch('/api/project')).json()).artworks[0].members[0].gen_params.style),'scroll');
  assert.deepEqual(errors,[]);
  console.log('Ten border previews and saved scrollwork passed');
 }finally{await browser.close()}
})()
