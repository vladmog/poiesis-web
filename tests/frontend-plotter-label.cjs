// Only use a disposable simulator or local static build.
const assert=require('node:assert/strict');
const {chromium,webkit}=require('playwright');
const port=Number(process.env.POIESIS_TEST_PORT);
assert(port>18000);
(async()=>{
 const browser=await (process.env.WEBKIT?webkit:chromium).launch(process.env.WEBKIT?{}:{channel:'chrome'});
 try{
  const page=await browser.newPage({hasTouch:true,viewport:{width:1180,height:820}});
  page.on('pageerror',e=>console.log(e.message));
  const ready=()=>page.waitForSelector('body[data-ready=true]',{timeout:80000});
  await page.goto('http://127.0.0.1:'+port);
  await ready();
  await page.evaluate(async()=>{
    async function post(path,body){
      const r=await fetch('/api/'+path,{method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json'}});
      if(!r.ok)throw Error(await r.text());
      return r.json();
    }
    const d=await post('projects/new',{name:'Label overlap '+Date.now()});
    const u='projects/'+d.project.slug+'/composition';
    const {revision}=await (await fetch('/api/'+u)).json();
    await post(u+'/apply',{base_revision:revision,areas:[{key:'sheet',kind:'paper',rect:{x:1,y:-.32,width:10,height:4,unit:'in'}}],
      elements:[{key:'crossing',parent:'sheet',source:{type:'program',generator:'borders',params:{style:'line'}}}]});
  });
  await page.reload();await ready();page.setDefaultTimeout(4500);
  const label=page.locator('[data-align-plotter]');
  await label.waitFor();
  const menu=page.locator('#plotter-alignment');
  for(const overlay of [false,true]){
    for(const touch of [false,true]){
      const b=await label.boundingBox(),x=b.x+b.width/2,y=b.y+b.height/2;
      const hits=await page.evaluate(({overlay,x,y})=>{
        if(overlay){
          const button=document.createElement('button');
          button.dataset.key='art:art1';button.id='test-overlap';
          button.style.cssText='position:fixed;left:'+(x-20)+'px;top:'+(y-10)+'px;width:40px;height:20px;pointer-events:auto';
          document.querySelector('#canvas-names').append(button);
        }
        return document.elementsFromPoint(x,y).map(el=>el.id||el.getAttribute('class'));
      },{overlay,x,y});
      assert(hits.includes('art-hit'),JSON.stringify(hits));
      if(overlay)assert.equal(hits[0],'test-overlap');
      if(touch)await page.touchscreen.tap(x,y);else await page.mouse.click(x,y);
      await menu.waitFor();
      await page.evaluate(()=>document.querySelector('#test-overlap')?.remove());
      await page.keyboard.press('Escape');
      await menu.waitFor({state:'hidden'});
    }
  }
  const b=await label.boundingBox();
  await page.mouse.click(b.x+b.width+45,b.y+b.height/2);
  await page.locator('#canvas-item-actions').waitFor();
  assert.equal(await menu.count(),0);
  console.log('Plotter wins overlap and adjacent drawing remains selectable',port);
 }finally{await browser.close()}
})()
