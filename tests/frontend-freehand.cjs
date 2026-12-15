const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({viewport:{width:1024,height:768}});
    await page.goto(process.env.STUDIO_TEST_URL || 'http://localhost:8730');
    await page.waitForSelector('body[data-ready="true"]');
    const draw = async (offset) => {
      await page.click('#canvas-sketch');
      await page.mouse.move(410,330+offset);
      await page.mouse.down();
      await page.mouse.move(505,375+offset,{steps:12});
      await page.mouse.up();
      const saved=page.waitForResponse(r=>r.url().endsWith('/composition/apply'));
      await page.click('#freehand-done');
      const result=await saved;
      assert(result.ok(),await result.text());
      await page.locator('.submitted-sketch').waitFor({state:'detached'});
    };
    await draw(0);
    await draw(60);
    const paths=()=>page.evaluate(async()=>{
      const r=await fetch('/api/plan',{method:'POST',headers:{'content-type':'application/json'},body:'{"canvas":true,"estimate":false}'});
      if(!r.ok) throw Error(await r.text());
      return (await r.json()).pieces.map(p=>p.polylines);
    });
    const original=await paths();
    assert.equal(original.length,2);
    assert(original.every(p=>p.flat().length>=2));
    await page.reload();
    await page.waitForSelector('body[data-ready="true"]');
    assert.deepEqual(await paths(),original);
    console.log('Both freehand drawings survived Done and reload, with identical strokes.');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
