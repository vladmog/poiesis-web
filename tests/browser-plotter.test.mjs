import test from 'node:test';
import assert from 'node:assert/strict';
import {plot,jog,motionSettings} from '../web-plotter/motion.mjs';
import {EbbPort} from '../web-plotter/serial.mjs';
test('one inch square uses 2032 steps per axis, lifts and returns to origin',async()=>{
  const vertices=[[0,0],[25.4,0],[25.4,25.4],[0,25.4],[0,0]];
  let a=0,b=0; const corners=[]; const commands=[];
  await plot([vertices],{command:async c=>{
    commands.push(c);
    if(c.startsWith('SM,')){
      const [,ms,da,db]=c.split(',').map(Number);
      assert.ok(ms<=81); a+=da;b+=db;
    }
  }},{},(x,y,down)=>{
    if(down && vertices.some(([vx,vy])=>Math.hypot(vx-x,vy-y)<0.00001)) corners.push([a,b]);
  },async()=>{});
  assert.equal(commands.at(-1),'EM,0,0');
  assert.deepEqual(corners,[[2032,2032],[4064,0],[2032,-2032],[0,0]]);
  assert.deepEqual(commands.filter(c=>c.startsWith('SP,')),['SP,1,130','SP,0,146','SP,1,130']);
});
test('controller button stops further motion',async()=>{
  const commands=[];
  await assert.rejects(plot([[[1,1],[2,2]]],{command:async c=>commands.push(c),buttonPressed:async()=>true},{},()=>{},async()=>{}),/Stopped/);
  assert.ok(commands.every(c=>!c.startsWith('SM,')));
});
test('serial framing waits for both data and acknowledgement',async()=>{
  let input;
  const decoder=new TextDecoder(),enc=new TextEncoder();
  const port={readable:new ReadableStream({start(c){input=c;}}),
    writable:new WritableStream({write(bytes){
      const out=decoder.decode(bytes)==='QB\r'?['1\r','\nOK\r\n']:['O','K\r\n'];
      out.forEach(s=>input.enqueue(enc.encode(s)));
    }}),close:async()=>{}};
  const device=new EbbPort(port);
  assert.equal(await device.buttonPressed(),true);
  assert.equal(await device.command('SP,1,250'),'OK');
  await device.close();
});

async function timed(paths,settings={}){
  let time=0,up=true,draw=0,travel=0,a=0,b=0,queueEnd=0,maxQueue=0;
  const commands=[],endpoints=[];
  await plot(paths,{command:async c=>{
    commands.push(c);time+=2; // Simulated serial acknowledgement
    if(c.startsWith('SP,'))up=c.startsWith('SP,1');
    if(c.startsWith('SM,')){
      const [,ms,da,db]=c.split(',').map(Number);
      assert(Math.max(Math.abs(da),Math.abs(db))<=25*ms);
      a+=da;b+=db;endpoints.push([(a+b)/160,(a-b)/160,up]);
      if(up)travel+=ms;else draw+=ms;
      queueEnd=Math.max(queueEnd,time)+ms;
      maxQueue=Math.max(maxQueue,queueEnd-time);
    }else assert(time>=queueEnd,'pendown and motor release wait for movement');
  }},{},()=>{},async ms=>{time+=ms;},[150,120],settings,()=>time);
  assert.equal(a,0);assert.equal(b,0);
  return {draw,travel,commands,time,maxQueue,endpoints};
}
test('independent drawing/travel speeds, acceleration, and bounded queue',async()=>{
  const line=[[[0,0],[100,0]]];
  const normal=await timed(line),fast=await timed(line,{speed_pendown:60}),slow=await timed(line,{speed_penup:20}),gentle=await timed(line,{accel:10});
  assert(fast.draw<normal.draw*.55);assert.equal(fast.travel,normal.travel);
  assert(slow.travel>2*normal.travel);assert.equal(slow.draw,normal.draw);
  assert(gentle.draw>normal.draw);assert(normal.maxQueue<=50);
});
test('dense inputs preserve reversals and substantial corners without a wait for every sample',async()=>{
  const path=Array.from({length:5001},(_,i)=>[i*.02,0]);
  path.push([65,0],[65,10]);
  const {endpoints,draw}=await timed([path]);
  assert(endpoints.length<400);assert(draw<4000);
  for(const [x,y] of [[100,0],[65,0],[65,10]])assert(endpoints.some(p=>p[0]===x&&p[1]===y&&!p[2]));
});
test('servo settings, joining preferences, strict order and clipping boundaries',async()=>{
  const paths=[[[1,1],[3,1]],[[3.1,1],[5,1]]];
  for(const [options,lifts] of [[{reordering:0},1],[{reordering:4},2],[{reordering:0,strict_order:true},2],[{reordering:0,breaks:[1]},2]]){
    const {commands}=await timed(paths,{...options,pen_pos_down:20,pen_pos_up:70,pen_rate_raise:60,pen_rate_lower:40});
    assert(commands.includes('SC,4,22438'));assert(commands.includes('SC,5,13450'));
    assert(commands.includes('SC,11,1294'));assert(commands.includes('SC,12,863'));
    assert.equal(commands.filter(c=>c.startsWith('SP,0')).length,lifts);
  }
});

test('bounds and unsupported servo profiles fail before the first USB command',async()=>{
  let writes=0;
  const device={command:async()=>{writes++;}};
  for(const [end,settings] of [[[60,0],{}],[[1,1],{accel:0}],[[1,1],{penlift:4}]]){
    await assert.rejects(plot([[[0,0],end]],device,{},()=>{},async()=>{},[55,42],settings));
  }
  assert.equal(writes,0);
});

test('a reversal slows before the vertex and accelerates away from it',async()=>{
  const {trajectory}=await import('../web-plotter/trajectory.mjs');
  const segments=[...trajectory([[0,0],[40,0],[0,0]],60,500)];
  let previous=0;
  const speeds=segments.map(({point,ms})=>{
    const speed=Math.abs(point[0]-previous)*1000/ms;previous=point[0];return speed;
  });
  const turn=segments.findIndex(s=>s.point[0]===40);
  assert(Math.max(...speeds)>55);
  for(const i of [0,turn,turn+1,speeds.length-1])assert(speeds[i]<8);
});

test('board pacing uses the actual FIFO depth and understands idle and queued status', async () => {
  for (const [version, depth, supported] of [
    ['unknown', 1, false], ['2.4.3', 1, false], ['2.4.4', 1, true],
    ['2.8.1', 1, true], ['3.0.0', 1, true], ['3.1.11', 8, false]
  ]) {
    const newer = version.startsWith('3.');
    let busy = true;
    const device = Object.create(EbbPort.prototype);
    device.version = 'EBB Firmware Version ' + version;
    device.command = async (command, match, trailingAck = false) => {
      const answers = newer ? {'QU,3': 'QU,' + depth, QG: busy ? '01' : '00'}
                            : {QM: busy ? 'QM,1,0,0,0' : 'QM,0,0,0,0'};
      assert(command in answers);
      assert.equal(trailingAck, command === 'QU,3');
      assert(match.test(answers[command]));
      return answers[command];
    };
    assert.equal(await device.hasSingleMotionSlot(), supported);
    if (supported) {
      assert.equal(await device.motionBusy(), true);
      busy = false;
      assert.equal(await device.motionBusy(), false);
    }
  }
});

test('one-slot board clocks successive moves and finishes before lifting or releasing motors', async () => {
  let time = 0, outstanding = [], lastCommand, penDown = false;
  const commands = [];
  const device = {
    hasSingleMotionSlot: async () => true,
    motionBusy: async () => outstanding.some(end => end > time),
    async command(command) {
      outstanding = outstanding.filter(end => end > time);
      commands.push(command);
      if (command.startsWith('SM,')) {
        if (outstanding.length === 2) time = outstanding.shift();
        outstanding.push(Math.max(time, outstanding.at(-1) ?? 0) + Number(command.split(',')[1]));
      } else {
        assert.equal(outstanding.length, 0, 'pen and motor controls wait for the board');
        if (command.startsWith('SP,')) {
          penDown = command.startsWith('SP,0');
          outstanding.push(time + Number(command.split(',')[2]));
        }
      }
      lastCommand = command;
    }
  };
  let timerWaitsDuringStroke = 0;
  await plot([[[0,0],[90,0]]], device, {}, () => {}, async ms => {
    if (penDown && lastCommand?.startsWith('SM,')) timerWaitsDuringStroke++;
    time += Math.max(50, ms); // Simulate a late browser timer.
  }, [100,100], {}, () => time);
  assert(commands.filter(c => c.startsWith('SM,')).length > 40);
  assert(timerWaitsDuringStroke <= 2, 'only the end of a stroke needs a timed drain');
  assert.equal(commands.at(-1), 'EM,0,0');
});

test('stock and brushless firmware profiles use the same timing model in replay and USB',async()=>{
  const {describeMotion,motionSettings}=await import('../web-plotter/motion.mjs');
  const paths=[[[1,1],[3,1]],[[3,1],[4,2]]];
  for(const lift of [1,2,3]){
    const options={penlift:lift,reordering:0,breaks:[1]};
    const actual=await timed(paths,options);
    const plan=describeMotion(paths,options,true);
    const delays=actual.commands.reduce((sum,c)=>/^(SM|SP),/.test(c)
      ? sum+Number(c.split(',')[c.startsWith('SP')?2:1]):sum,0);
    assert(Math.abs(delays-plan.seconds*1000)<1);
    assert.equal(plan.lifts,2);
    assert.deepEqual(plan.segments.at(-1)[3],[0,0]);
    if(lift===3){
      assert(actual.commands.includes('SC,4,9720'));
      assert(actual.commands.includes('SC,5,7560'));
      assert(actual.commands.includes('SC,8,1'));
      assert(actual.commands.includes('SP,0,'+motionSettings(options).penTimes[1]+',2'));
    }
  }
});

test('USB release reads both drivers, retries a queued disable, and rejects a stuck motor',async()=>{
  for(const version of ['2.7.0','2.8.1']){
    for(const stuck of [false,true]){
      const device=Object.create(EbbPort.prototype);
      device.version='EBB Firmware Version '+version;
      let releases=0,queries=0;
      device.command=async(cmd,match,ack)=>{
        if(cmd==='EM,0,0'){releases++;return 'OK';}
        const on=stuck || releases===1;
        let reply;
        if(version==='2.8.1'){
          assert.equal(cmd,'QE');assert.equal(ack,true);reply=on?'0,16':'0,0';
        }else{
          assert(['PI,E,0','PI,C,1'].includes(cmd));
          reply=on && cmd==='PI,C,1'?'PI,0':'PI,1';
        }
        queries++;assert(match.test(reply));return reply;
      };
      if(stuck)await assert.rejects(device.releaseMotors(),/still reports a powered/);
      else await device.releaseMotors();
      assert(queries>=5);assert.equal(releases,2);
    }
  }
});

test('jog streams a continuous move to its exact endpoint before releasing',async()=>{
  for(const singleSlot of [true,false]){
    let t=0,endTime=0,previousEnd=0,moves=0,gaps=0,a=0,b=0,powered=false;
    const device={
      hasSingleMotionSlot:async()=>singleSlot,
      motionBusy:async()=>t<endTime,
      async command(cmd){
        if(cmd==='EM,1,1'){assert.equal(powered,false);powered=true;return;}
        assert(powered);assert(cmd.startsWith('SM,'));
        if(singleSlot)t=Math.max(t,previousEnd);
        t+=3; // Host-to-board latency.
        if(moves++ && t>endTime)gaps++;
        const [,ms,da,db]=cmd.split(',').map(Number);
        previousEnd=endTime;endTime=Math.max(t,endTime)+ms;a+=da;b+=db;
      },
      async releaseMotors(){assert(t>=endTime);powered=false;}
    };
    await jog([[2,3],[27,9]],device,motionSettings(),false,async ms=>{t+=ms;},()=>t);
    assert(moves>5);assert.equal(gaps,0);assert.equal(powered,false);
    assert.deepEqual([a,b],[2480,1520]);
  }
});
