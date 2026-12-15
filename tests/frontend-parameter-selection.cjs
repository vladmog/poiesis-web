const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:900},hasTouch:true});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const ready=()=>page.locator('body[data-ready=true]').waitFor({timeout:90000});
    await page.goto(process.env.STUDIO_TEST_URL || 'http://localhost:8730/');
    await ready();
    const region=await page.evaluate(async()=>{
      const api=async(path,body)=>{
        const response=await fetch(new URL('api/'+path,document.baseURI),body && {
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
        if(!response.ok)throw Error(await response.text());
        return response.json();
      };
      const {project}=await api('project');
      const url='projects/'+project.slug+'/composition';
      const {created_area}=await api('areas/draw',{kind:'region',name:'Drawing area',start:[3.7,2.6],end:[4.6,3.4]});
      const {artworks}=await api('artwork/text?area='+created_area,{text:'Original',options:{}});
      const snap=await api(url);
      const vars={definitions:[{name:'wording',type:'text',value:'Example'}],bindings:[{artwork:artworks.at(-1).id,name:'wording',field:'text'}],
        groups:['First','Second'].map((name,i)=>({id:name,name,x:1+i*4,y:2,width:2.5,height:2,
          inputs:[{kind:'text',variable:{name:'wording'}}]}))};
      await api(url+'/apply',{variables:vars,base_revision:snap.revision});
      return created_area;
    });
    await page.reload();
    await ready();
    const groups=page.locator('.parameter-panel');
    const first=groups.filter({has:page.getByRole('button',{name:'First',exact:true})});
    const selected=page.locator('.parameter-panel.selected');
    const count=async n=>page.waitForFunction(n=>document.querySelectorAll('.parameter-panel.selected').length===n,n);
    await first.locator('.pg-move').tap();
    await count(1);
    assert.equal(await first.locator('.pg-move').getAttribute('aria-pressed'),'true');
    const box=await first.boundingBox();
    await page.touchscreen.tap(box.x-10,box.y+12);
    await count(0);
    const input=first.locator('input');
    await input.focus();
    await input.press('End');
    await input.press('Backspace');
    assert.equal(await input.inputValue(),'Exampl');
    await first.locator('.pg-move').click();
    await first.getByRole('button',{name:'Delete parameter group'}).click();
    await first.waitFor({state:'detached'});
    assert.equal(await groups.count(),1);
    assert.equal(await groups.locator('input').inputValue(),'Exampl');
    const snapshot=()=>page.evaluate(async()=>(await fetch(new URL('api/project',document.baseURI))).json());
    const saved=await snapshot();
    assert.equal(saved.project.variables.bindings.length,1);
    assert.equal(saved.project.variables.definitions[0].value,'Exampl');
    assert(saved.areas.some(a=>a.id===region));
    const undo=page.locator('[data-history=undo]:visible').first();
    await undo.click();
    await first.waitFor();
    const boxes=await groups.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
    await page.mouse.move(Math.min(...boxes.map(r=>r.left))-12,Math.min(...boxes.map(r=>r.top))-12);
    await page.mouse.down();
    await page.mouse.move(Math.max(...boxes.map(r=>r.right))+12,Math.max(...boxes.map(r=>r.bottom))+12,{steps:12});
    await page.mouse.up();
    await count(2);
    await page.locator('#btn-group-delete').click();
    await groups.first().waitFor({state:'detached'});
    assert.equal(await groups.count(),0);
    assert(!(await snapshot()).areas.some(a=>a.id===region));
    await undo.click();
    await first.waitFor();
    assert.equal(await groups.count(),2);
    assert.equal(await selected.count(),0);
    assert((await snapshot()).areas.some(a=>a.id===region));
    await page.reload();
    await ready();
    assert.equal(await groups.count(),2);
    assert.deepEqual(errors,[]);
    console.log('Tap, deselect, edit text, delete, marquee delete, Undo, and reload passed.');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
