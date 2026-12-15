const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
  const browser=await chromium.launch({channel:'chrome'});
  const page=await browser.newPage();
  page.on('pageerror',err=>console.error(err.message));
  try{
    const base=process.env.STUDIO_TEST_URL || 'http://localhost:8730/';
    // The synthetic board receives the same commands as Web Serial.
    await page.addInitScript(()=>{
      window.commands=[];
      Object.defineProperty(navigator,'serial',{value:{requestPort:async()=>{
        let rx, motors=16, firstLift=true;
        return {open:async()=>{},close:async()=>{},readable:new ReadableStream({start(c){rx=c;}}),
          writable:new WritableStream({write(bytes){
            const cmd=new TextDecoder().decode(bytes).trim();
            commands.push(cmd);
            if(cmd.startsWith('EM,'))motors=cmd==='EM,0,0'?0:16;
            // Fault injection: the board is powered again after initial setup.
            if(firstLift && cmd.startsWith('SP,')){motors=16;firstLift=false;}
            window.boardMotors=motors;
            const reply=cmd==='V'?'EBB Firmware Version 2.8.1':cmd==='QE'?motors+','+motors+'\rOK':cmd==='QM'?'QM,0,0,0,0':cmd==='QB'?'0\rOK':'OK';
            rx.enqueue(new TextEncoder().encode(reply+'\r'));
          }})};
      }}});
      window.call=async(route,method='GET',value)=>{
        const r=await fetch(new URL('api/'+route,document.baseURI),{
          method,body:value instanceof FormData?value:JSON.stringify(value),
          headers:value instanceof FormData?{}:{'content-type':'application/json'}});
        if(!r.ok)throw Error(route+' '+await r.text());
        return r.json();
      };
    });
    async function waitForStatus(predicate){
      const until=Date.now()+60000;
      let status;
      do {
        status=await page.evaluate(()=>call('status'));
        if(predicate(status))return status;
        await page.waitForTimeout(150);
      }while(Date.now()<until);
      throw Error('Unexpected plotter status: '+JSON.stringify(status));
    }
    await page.goto(base);await page.waitForSelector('body[data-ready=true]');
    const photo=fs.readFileSync(path.join(__dirname,'fixtures/two-colors.heic')).toString('base64');
    const data=await page.evaluate(async photo=>{
      const doc=await call('areas/draw','POST',{kind:'paper',name:'Check',start:[0,0],end:[1,1]});
      const area=doc.project.selected_area;
      const form=new FormData();
      form.append('file',new File([Uint8Array.from(atob(photo),c=>c.charCodeAt(0))],'two-colors.heic'));
      form.append('area',area);
      await call('artwork/photo/upload','POST',form);
      const text=await call('artwork/text?area='+area,'POST',{name:'Probe',text:'H',options:{font:'Helvetica',weight:'bold',size_in:.2}});
      const art=text.project.selected_artwork, scope={scope:'artwork',id:art};
      const plan=await call('plan','POST',scope);
      const all=await call('plan','POST',{scope:'area',id:area});
      const route=await call('plot/optimize','POST',scope);
      await call('connect','POST',{target:'simulator'});
      const sim=await call('plot','POST',{...scope,prepared_route:route.prepared_route,wait_for_view:true});
      const id=sim.plot.simulation.id;
      const track=await call('plot/simulation/'+id);
      await call('plot/simulation/'+id+'/play','POST');
      return {area,art,slug:doc.project.slug,pieces:plan.pieces.length,areaPieces:all.pieces.length,
        seconds:plan.estimate.time_estimate,improvement:route.before_in-route.after_in,segments:track.segments.length};
    },photo);
    assert.equal(data.pieces,1);assert.equal(data.areaPieces,2);assert(data.seconds>0&&data.segments>2&&data.improvement>=0);
    console.log('HEIC import, bold block text, area and drawing scopes, route optimization and timed replay passed');
    await waitForStatus(st=>!st.busy);
    await page.evaluate(()=>call('disconnect','POST'));
    await page.reload();await page.waitForSelector('body[data-ready=true]');
    const hit=page.locator('.artwork .art-hit').last();
    await hit.waitFor({state:'attached'});
    const point=await hit.evaluate(el=>{
      const p=el.getPointAtLength(el.getTotalLength()/4).matrixTransform(el.getScreenCTM());
      return {x:p.x,y:p.y};
    });
    await page.mouse.move(point.x,point.y);
    assert(await page.evaluate(({x,y})=>!!document.elementFromPoint(x,y)?.closest('.artwork'),point));
    const view=page.locator('#preview .stage > svg').first(), beforePan=await view.getAttribute('viewBox');
    await page.mouse.down({button:'right'});
    await page.mouse.move(point.x+35,point.y+20,{steps:4});
    assert.notEqual(await view.getAttribute('viewBox'),beforePan);
    assert.equal(await page.evaluate(()=>!!document.activeElement.closest('.artwork')),false);
    await page.mouse.up({button:'right'});
    if(await page.locator('body').getAttribute('data-workspace')!=='plot')await page.click('#btn-review-plot');
    for(const [key,value] of [['pen_pos_up','71'],['pen_pos_down','27']]){
      const saved=page.waitForResponse(r=>r.url().endsWith('/api/settings') && r.request().method()==='PUT');
      const field=page.locator('#plot-'+key);
      await field.fill(value);await field.press('Tab');assert((await saved).ok());
      await page.waitForFunction(([key,value])=>document.getElementById('set-'+key).value===value,[key,value]);
    }
    await page.reload();await page.waitForSelector('body[data-ready=true]');
    if(await page.locator('body').getAttribute('data-workspace')!=='plot')await page.click('#btn-review-plot');
    assert.equal(await page.inputValue('#plot-pen_pos_up'),'71');
    assert.equal(await page.inputValue('#plot-pen_pos_down'),'27');
    await page.click('#usb-connect');
    await waitForStatus(st=>st.target==='plotter');
    const machine=await page.evaluate(async()=>{
      if(!commands.includes('SC,4,22618') || !commands.includes('SC,5,14709'))
        throw Error('USB pen heights do not match the saved Plot fields');
      const power=()=>commands.filter(c=>c.startsWith('EM,'));
      const connected=await call('status');
      if(connected.motors_on || !connected.automatic_motor_release || boardMotors!==0 || commands.at(-1)!=='QE' || power().includes('EM,1,1'))
        throw Error('USB connection did not start released');
      commands.length=0;
      const start=await call('goto','POST',{x:.1,y:.2});
      const next=await call('jog','POST',{dx:.1,dy:0});
      if(start.motors_on || next.motors_on || power().join('|')!=='EM,1,1|EM,0,0|EM,1,1|EM,0,0')
        throw Error('Each manual move should power up and release independently');
      commands.length=0;
      await call('jog','POST',{dx:0,dy:0});
      const doc=await call('project');
      const page=doc.areas.find(p=>p.name==='Check');
      const comp='projects/'+doc.project.slug+'/composition';
      await call(comp+'/apply','POST',{base_revision:(await call(comp)).revision,
        plotter_alignment:{area:page.id,edge:'top',corner:start.position,along:next.position}});
      const pose=(await call('project')).project.plotter_pose;
      if(Math.abs(pose.x+.1)>1e-6 || Math.abs(pose.y+.2)>1e-6)throw Error('Incorrect registered origin');
      await call(comp+'/apply','POST',{base_revision:(await call(comp)).revision,plotter_alignment:{area:page.id,edge:'top'}});
      await call('pen_test','POST');
      const released=await call('motors','POST',{on:false});
      const restored=await call('motors','POST',{on:true,assert_unmoved:true});
      if(power().includes('EM,1,1') || restored.motors_on)throw Error('Idle actions powered the motors');
      await call('home','POST');
      commands.length=0;
      await call('settings','PUT',{penlift:3});
      await call('pen','POST',{action:'down'});await call('pen','POST',{action:'up'});
      if(power().length)throw Error('Editing settings or moving the pen switched motor power');
      return {start:start.position,next:next.position,released:released.position_known,
        restored:restored.position,brushless:commands.some(c=>/^SP,0,\d+,2$/.test(c))&&commands.includes('SC,8,1')};
    });
    assert.deepEqual(machine,{start:[.1,.2],next:[.2,.2],released:false,restored:[.2,.2],brushless:true});
    console.log('Browser USB jog, Go to, pen test, release, recover and brushless command profile passed');
    await page.locator('#plot-scope').selectOption('artwork:'+data.art);
    await page.click('#optimize-plot');await page.waitForFunction(()=>document.querySelector('#optimize-result').textContent.includes('→'));
    await page.click('#btn-plot');
    const finished=await waitForStatus(st=>!st.busy && st.plot.report?.time_estimate>0);
    assert.equal(finished.motors_on,false);assert.equal(finished.position_known,true);
    assert.deepEqual(finished.position,[0,0]);
    assert(await page.evaluate(()=>commands.at(-1)==='EM,0,0'));
    console.log('Selected drawing plotted via the optimized route and released the virtual motors');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
