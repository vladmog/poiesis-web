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
    const d=await post('projects/new',{name:'Matrix '+Date.now()});
    const url='projects/'+d.project.slug+'/composition';
    const {revision}=await (await fetch('/api/'+url)).json();
    await post(url+'/apply',{base_revision:revision,areas:[{key:'frame',rect:{x:1,y:1,width:7,height:3,unit:'in'}}],
      elements:[{key:'matrix',name:'Matrix',parent:'frame',source:{type:'program',generator:'fretboard_matrix'}}]});
    if(!(await (await fetch('/api/status')).json()).connected)await post('connect',{target:'simulator'});
  });
  await page.reload();await ready();
  const open=()=>page.locator('#canvas-names [data-key^="art:"]').first().click();
  await open();
  const track=page.locator('.matrix-track');await track.waitFor();
  const field=k=>page.locator('#gen-fields [data-role=value][data-key="'+k+'"]');
  const saved=async (key,value)=>page.waitForFunction(async ([k,v])=>(await (await fetch('/api/project')).json()).artworks[0].members[0].gen_params[k]===v,[key,value]);
  await page.waitForTimeout(350);
  await page.screenshot({path:'/tmp/board-'+port+'.png'});const box=await track.boundingBox();
  async function drag(sel,step){
    const q=await page.locator(sel).boundingBox(),x=q.x+q.width/2,y=q.y+q.height/2;
    await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+step*box.width/25,y,{steps:6});await page.mouse.up();
  }
  await drag('.matrix-band',3);await saved('last_fret',12);assert.equal(await field('first_fret').inputValue(),'3');
  await drag('.matrix-end:last-child',2);await saved('last_fret',14);
  await drag('.matrix-end:nth-child(2)',1);await saved('first_fret',4);
  const edit=()=>page.getByRole('button',{name:/Edit markers/}).click();
  await edit();
  const connections=()=>page.getByRole('button',{name:'Connections',exact:true}).click();
  await connections();
  const pair=async()=>{
    await page.locator('.matrix-cells button').first().click();
    await page.locator('.matrix-cells button').nth(2).click();
  };
  await pair();
  assert.equal(await page.locator('.matrix-links line').count(),1);
  await page.locator('.matrix-editor').getByLabel('Repeat by octave').check();
  assert(await page.locator('.matrix-links line').count()>1);
  await page.locator('.matrix-editor').getByRole('button',{name:'Done',exact:true}).click();
  await saved('repeat_connections',true);
  await page.reload();await ready();await open();await edit();await connections();
  assert(await page.locator('.matrix-links line').count()>1);
  await pair();
  assert.equal(await page.locator('.matrix-links line').count(),0);
  await page.getByRole('button',{name:'Spelling'}).click();
  await page.getByLabel('Spell 6',{exact:true}).selectOption('bb7');
  assert(await page.locator('.matrix-cells button').filter({hasText:'bb7'}).count());
  await page.locator('.matrix-editor').getByRole('button',{name:'Done',exact:true}).click();
  await saved('spellings','bb7');
  await page.reload();await ready();await open();await edit();
  assert(await page.locator('.matrix-cells button').filter({hasText:'bb7'}).count());
  const cell=page.locator('.matrix-cells button');
  await page.screenshot({path:'/tmp/editor-'+port+'.png'});await cell.first().click();await cell.nth(2).click();
  async function hold(cell){
    const q=await cell.boundingBox();
    await page.mouse.move(q.x+q.width/2,q.y+q.height/2);
    await page.mouse.down();await page.waitForTimeout(600);await page.mouse.up();
  }
  await hold(cell.first());
  const copies=page.locator('.matrix-cells [data-marker=copy]');
  assert.equal(await copies.count(),3);
  const colorMode=()=>page.locator('.matrix-modes').getByText('Color',{exact:true}).click();
  await colorMode();
  assert.equal(await cell.nth(1).isDisabled(),true);
  await hold(cell.first());
  assert.equal(await page.locator('.matrix-cells [aria-pressed=true]').count(),1);
  await cell.first().click();
  assert.equal(await page.locator('.matrix-cells [aria-pressed=true]').count(),2);
  await page.locator('.matrix-editor').getByText('Done',{exact:true}).click();
  await saved('markers','selected');
  await field('colors').uncheck();await saved('colors',false);
  await field('colors').check();await saved('colors',true);
  await page.reload();await ready();await open();await edit();await colorMode();
  assert.equal(await page.locator('.matrix-cells [aria-pressed=true]').count(),2);
  await page.locator('.matrix-editor').getByText('Color all',{exact:true}).click();
  await page.locator('.matrix-modes').getByText('Markers',{exact:true}).click();
  await page.getByText('Keep 5',{exact:true}).click();await saved('uncolored','');
  await page.reload();await ready();await open();await edit();
  assert.equal(await cell.first().getAttribute('data-marker'),'source');
  assert.equal(await copies.count(),3);
  await copies.first().click();
  await hold(cell.first());
  assert.equal(await copies.count(),0);
  assert.equal(await page.locator('.matrix-cells [aria-pressed=true]').count(),3);
  await cell.nth(16).click();
  await page.getByText('Keep 2',{exact:true}).click();await saved('positions','3:4 3:6');
  assert.equal(await field('color_style').inputValue(),'hatch');
  await field('color_style').selectOption('ring');await saved('color_style','ring');
  assert.equal(await field('clearance_mm').isVisible(),false);
  await field('labels').selectOption('blank');await saved('labels','blank');
  await page.reload();await ready();await open();await edit();
  assert.equal(await page.locator('.matrix-cells [aria-pressed=true]').count(),2);
  await page.locator('.matrix-editor').getByText('Cancel').click();
  assert.equal(await field('color_style').inputValue(),'ring');
  await field('labels').selectOption('notes');await saved('labels','notes');
  await page.waitForTimeout(500);
  const [download]=await Promise.all([page.waitForEvent('download'),page.click('#btn-canvas-export')]);
  assert.equal((fs.readFileSync(await download.path(),'utf8').match(/<path /g)||[]).length,3);
  await page.click('#btn-review-plot');if(await page.locator('#usb-simulator').isVisible())await page.click('#usb-simulator');await page.click('#btn-plot');
  await page.waitForSelector('.pen-passes');
  const select=page.locator('.pen-map select');assert.equal(await select.count(),3);
  assert.match(await select.nth(1).getAttribute('aria-label'),/ · /);
  assert.doesNotMatch(await select.nth(1).innerText(),/ · /);
  const load=page.getByLabel('Load pen',{exact:true});
  const preview=page.locator('.pen-preview svg g');
  const strokes=()=>preview.evaluateAll(gs=>gs.map(g=>[g.getAttribute('stroke'),g.style.opacity]));
  const black=await select.first().inputValue(),ink=await select.nth(1).inputValue();
  assert.deepEqual(await strokes(),[[black,'1'],[ink,'1'],[await select.nth(2).inputValue(),'1']]);
  await load.selectOption(ink);
  await select.nth(2).selectOption(ink);
  assert.equal(await load.inputValue(),ink);
  assert.deepEqual(await strokes(),[[black,'1'],[ink,'1'],[ink,'1']]);
  await page.locator('[data-preview=single]').click();
  assert.deepEqual(await strokes(),[[black,'0.09'],[ink,'1'],[ink,'1']]);
  await page.locator('[data-preview=all]').click();
  assert.deepEqual(await strokes(),[[black,'1'],[ink,'1'],[ink,'1']]);
  await load.selectOption(black);
  assert.equal(await page.locator('[aria-label="Load pen"] option').count(),2);
  await page.getByRole('button',{name:'Plot this pen'}).click();
  await page.waitForSelector('.pen-passes .pen-map select:disabled',{timeout:45000});
  await page.locator('.pen-passes').getByText('Cancel').click();
  assert.deepEqual(errors,[]);
  console.log('Passed fret window, retained positions, SVG and simulator pen swap',port);
 }catch(e){await page.screenshot({path:'/tmp/matrix-'+port+'.png'});throw e}
 finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
