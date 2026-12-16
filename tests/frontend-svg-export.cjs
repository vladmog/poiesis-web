const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:900}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const ready=()=>page.locator('body[data-ready=true]').waitFor({timeout:90000});
    await page.goto(process.env.STUDIO_TEST_URL || 'http://localhost:8730/');
    await ready();
    const paper=await page.evaluate(async()=>{
      async function post(path,body){
        const response=await fetch(new URL('api/'+path,document.baseURI),{
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
        if(!response.ok)throw Error(await response.text());
        return response.json();
      }
      const paper=(await post('areas/draw',{kind:'paper',name:'Sheet',start:[1,1],end:[8,6]})).created_area;
      for(const [i,name] of ['One & two','Three','Outside'].entries()){
        const x=2+i*3.5;
        const {created_area}=await post('areas/draw',{kind:'region',parent:i<2?paper:null,start:[x,2],end:[x+1.5,4]});
        await post('artwork/text?area='+created_area,{text:'Test',name,options:{}});
      }
      const {project}=await (await fetch(new URL('api/project',document.baseURI))).json();
      const url='projects/'+project.slug+'/composition';
      const snap=await (await fetch(new URL('api/'+url,document.baseURI))).json();
      await post(url+'/apply',{base_revision:snap.revision,variables:{
        groups:[{id:'panel',name:'Controls',x:2,y:4.5,width:2,height:1}]}});
      return paper;
    });
    await page.reload();
    await ready();
    page.setDefaultTimeout(8000);
    const labels=page.locator('#canvas-names button[data-key^="art:"]');
    const paperLabel=page.locator('#canvas-names button[data-key="area:'+paper+'"]');
    await paperLabel.click();
    assert(await page.locator('#btn-canvas-export').isHidden());
    async function check(button,names){
      const [download]=await Promise.all([page.waitForEvent('download'),page.locator(button).click()]);
      assert.match(download.suggestedFilename(),/\.svg$/);
      const xml=await fs.readFile(await download.path(),'utf8');
      const file=await page.evaluate(xml=>{
        const doc=new DOMParser().parseFromString(xml,'image/svg+xml');
        const svg=doc.documentElement;
        return {root:svg.localName,width:svg.getAttribute('width'),box:svg.getAttribute('viewBox'),
          elements:Array.from(svg.children,p=>p.localName),
          names:Array.from(svg.querySelectorAll('title'),t=>t.textContent),
          paths:Array.from(svg.querySelectorAll('path'),p=>p.getAttribute('d'))};
      },xml);
      assert.equal(file.root,'svg');
      assert.deepEqual(file.elements,names.map(()=>'path'));
      assert.deepEqual(file.names,names);
      const box=file.box.split(' ').map(Number);
      assert.equal(file.width,box[2]+'in');
      assert(box[0]>1 && box[1]>1 && box[0]+box[2]<8 && box[1]+box[3]<6);
      for(const [i,name] of names.entries()){
        const strokes=await page.locator('g.artwork[aria-label="Edit '+name+'"] .art-stroke').evaluateAll(nodes=>
          nodes.map(n=>n.getAttribute('d') || 'M'+n.getAttribute('points').split(' ').join('L')).join(' '));
        assert(strokes.length>0);
        assert.equal(file.paths[i],strokes);
      }
    }
    await labels.filter({hasText:'One'}).click();
    await check('#btn-canvas-export',['One & two']);
    await labels.filter({hasText:'Three'}).click({modifiers:['Shift']});
    await check('#btn-group-export',['One & two','Three']);
    const rect=await page.locator('#preview [data-area="'+paper+'"]').first().boundingBox();
    await page.mouse.move(rect.x-12,rect.y-12);
    await page.mouse.down();
    await page.mouse.move(rect.x+rect.width+12,rect.y+rect.height+12,{steps:12});
    await page.mouse.up();
    await page.locator('.parameter-panel.selected').waitFor();
    assert.equal(await paperLabel.getAttribute('aria-pressed'),'true');
    await check('#btn-group-export',['One & two','Three']);
    assert.deepEqual(errors,[]);
    console.log('Single, Shift selection and mixed marquee exports match the canvas pen paths.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
