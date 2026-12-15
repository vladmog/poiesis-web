const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const context = await browser.newContext({viewport:{width:390,height:844}});
    const page = await context.newPage();
    page.setDefaultTimeout(60000);
    const base = process.env.STUDIO_TEST_URL || 'http://localhost:8730/';
    const url = name => new URL(name,base).href;
    await page.addInitScript(()=>{
      window.observedStages = [];
      const stages = new MutationObserver(()=>{
        const stage = document.getElementById('startup-stage')?.textContent;
        if (stage && stage !== window.observedStages.at(-1)) window.observedStages.push(stage);
      });
      stages.observe(document,{childList:true,subtree:true});
      const fetchResource = window.fetch.bind(window);
      window.fetch = async (...args)=>{
        const target = new URL(args[0].url || args[0],location.href);
        if (target.pathname.endsWith('/api/project') && sessionStorage.failOpeningProject) {
          return new Response('Test project could not open',{status:503});
        }
        return fetchResource(...args);
      };
    });
    let release;
    const gate = new Promise(resolve=>{release=resolve;});
    await page.route(url('boot.js'),async route=>{await gate;await route.continue();},{times:1});
    await page.goto(base,{waitUntil:'commit'});
    const panel = page.locator('#studio-startup');
    const retry = panel.getByRole('button',{name:'Retry'});
    await panel.waitFor();
    await retry.waitFor({timeout:22000});
    assert.match(await panel.innerText(),/No new progress reported/);
    assert.match(await panel.innerText(),/\d+s elapsed/);
    await page.evaluate(()=>sessionStorage.failOpeningProject='1');
    release();
    await page.getByText('Studio couldn’t open',{exact:true}).waitFor();
    assert.match(await panel.innerText(),/Test project could not open/);
    await page.evaluate(()=>sessionStorage.removeItem('failOpeningProject'));
    await retry.click();
    await page.waitForSelector('body[data-ready=true]');
    await panel.waitFor({state:'detached'});
    const observed=await page.evaluate(()=>window.observedStages);
    for(const stage of ['Starting the drawing engine…','Loading drawing tools…','Restoring saved files from this browser…','Starting Studio…','Opening the editor…','Preparing the canvas…']) {
      assert(observed.includes(stage),stage+' was missing: '+observed.join(', '));
    }
    const other=await context.newPage();
    await other.goto(base);
    await other.getByText('Studio couldn’t open',{exact:true}).waitFor();
    assert.match(await other.locator('#startup-message').innerText(),/another tab/);
    const box=await other.locator('#studio-startup').boundingBox();
    assert(box.x>=0 && box.x+box.width<=390);
    console.log('Delayed first load, all startup stages, project-open failure, retry, and second-tab lock passed.');
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
