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
    for(const style of ['corners','line','double','solid','heart','vine','deco','film','ribbon','pearls','scroll']){
      const body={base_revision:revision,areas:[{key:'strip',rect:{x:1,y:1,width:2.5,height:6,unit:'in'}}],
        elements:[{key:'frame',parent:'strip',source:{type:'program',generator:'borders',params:{style,thickness:4}}}]};
      const preview=await post(url+'/preview',body);
      if(!preview.plan.pieces[0]?.polylines?.length)throw Error('No strokes for '+style);
      if(style==='corners'){
        const lines=preview.plan.pieces[0].polylines;
        if(lines.length!==4 || lines.some(path=>path.length!==3))throw Error('Invalid corners');
      }
      if(style==='scroll')await post(url+'/apply',body);
    }
  });
  await page.reload();await ready();
  await page.waitForSelector('#preview .art-stroke');
  assert.equal(await page.evaluate(async()=> (await (await fetch('/api/project')).json()).artworks[0].members[0].gen_params.style),'scroll');
  const open=()=>page.locator('#canvas-names [data-key^="art:"]').first().click();
  await open();
  const field=k=>page.locator('#gen-fields [data-parameter-field="'+k+'"]');
  await field('style').locator('select').selectOption('corners');
  for(const key of ['thickness','repeat','inset'])assert.equal(await field(key).isVisible(),false);
  for(const key of ['corner_length','corner_inset'])assert.equal(await field(key).isVisible(),true);
  await page.waitForFunction(async()=> (await (await fetch('/api/project')).json()).artworks[0].members[0].gen_params.style==='corners');
  await field('corner_length').locator('input[type=range]').press('ArrowRight');
  await page.waitForFunction(async()=> (await (await fetch('/api/project')).json()).artworks[0].members[0].gen_params.corner_length===2.3);
  await page.reload();await ready();await open();
  assert.equal(await field('style').locator('select').inputValue(),'corners');
  assert.equal(await field('corner_inset').locator('input[type=range]').inputValue(),'3.56');
  assert.deepEqual(errors,[]);
  console.log('Eleven border previews and saved scrollwork passed');
 }finally{await browser.close()}
})()
