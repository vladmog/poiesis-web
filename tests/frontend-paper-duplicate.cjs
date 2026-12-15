const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:900}});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(process.env.STUDIO_TEST_URL || 'http://localhost:8730/');
    const ready = () => page.waitForSelector('body[data-ready=true]',{timeout:60000});
    await ready();
    const source = await page.evaluate(async () => {
      const post = async (route,body) => {
        const res = await fetch(new URL('api/'+route,document.baseURI),{
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
        });
        if (!res.ok) throw Error(await res.text());
        return res.json();
      };
      const paper = (await post('areas/draw',{kind:'paper',name:'Source',start:[1,1],end:[5,5]})).created_area;
      const region = (await post('areas/draw',{kind:'region',parent:paper,start:[2,2],end:[4,4]})).created_area;
      const form = new FormData();
      form.append('file',new File(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M1 1L9 9L2 7"/></svg>'],'Lines.svg'));
      const upload = await fetch(new URL('api/artwork/svg/upload?area='+region,document.baseURI),{method:'POST',body:form});
      if (!upload.ok) throw Error(await upload.text());
      return paper;
    });
    await page.reload();
    await ready();
    const labels = page.locator('#canvas-names button');
    const label = id => page.locator('#canvas-names button[data-key="area:'+id+'"]');
    const project = () => page.evaluate(async () => (await fetch(new URL('api/project',document.baseURI))).json());
    await label(source).click();
    await labels.filter({hasText:/^Lines(?:\.svg)?$/i}).click({modifiers:['Shift']});
    await page.click('#btn-group-duplicate');
    const copyLabel = labels.filter({hasText:/^Source copy$/});
    const copy = (await copyLabel.getAttribute('data-key')).slice('area:'.length);
    const drag = async (id,dx,dy) => {
      const {x,y,width,height} = await label(id).boundingBox();
      const saved = page.waitForResponse(r=>r.url().endsWith('/areas/'+id+'/translate'),{timeout:5000});
      await page.mouse.move(x+width/2,y+height/2);
      await page.mouse.down();
      await page.mouse.move(x+width/2+dx,y+height/2+dy,{steps:6});
      await page.mouse.up();
      assert((await saved).ok());
    };
    const quad = (doc,id) => doc.areas.find(a=>a.id===id).quad;
    const child = (doc,id) => doc.areas.find(a=>a.parent===id).id;
    const ink = () => page.evaluate(async () => {
      const response = await fetch(new URL('api/plan',document.baseURI),{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({scope:'all',canvas:true,estimate:false}),
      });
      if (!response.ok) throw Error(await response.text());
      return Object.fromEntries((await response.json()).pieces.map(piece=>[piece.area,piece.polylines.flat()]));
    });
    const start = await project();
    const firstInk = await ink();
    await drag(copy,75,30);
    const moved = await project();
    assert.deepEqual(quad(moved,source),quad(start,source));
    assert.notDeepEqual(quad(moved,copy),quad(start,copy));
    await drag(source,-35,50);
    const end = await project();
    const finalInk = await ink();
    assert.deepEqual(quad(end,copy),quad(moved,copy));
    assert.notDeepEqual(quad(end,source),quad(start,source));
    for (const id of [source,copy]) {
      const region = child(end,id);
      assert(firstInk[region].length>0);
      assert.equal(finalInk[region].length,firstInk[region].length);
      for (const axis of [0,1]) {
        const delta = key=>quad(end,key)[0][axis]-quad(start,key)[0][axis];
        assert(Math.abs(delta(region)-delta(id))<1e-7);
        // Each published pen coordinate is rounded to four decimal inches.
        firstInk[region].forEach((pt,i)=>assert(Math.abs(finalInk[region][i][axis]-pt[axis]-delta(id))<=0.000101));
      }
    }
    await page.reload();
    await ready();
    const reopened = await project();
    for (const id of [source,copy]) assert.deepEqual(quad(reopened,id),quad(end,id));
    // Distinct paper roots still have their shared move handle after duplication.
    await label(source).click();
    await label(copy).click({modifiers:['Shift']});
    await page.click('#btn-group-duplicate');
    await labels.filter({hasText:/^Source copy copy$/}).waitFor();
    assert.equal(await page.locator('body').getAttribute('data-selecting'),'true');
    await page.locator('[data-group-move]').waitFor();
    assert.deepEqual(errors,[]);
    console.log('Both paper labels moved independently with their contents; multiple copied papers retained their group handle.');
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
