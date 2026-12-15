import {simplify,trajectory} from './trajectory.mjs';
// Millimetres in paper space. EBB EM,1,1 selects 16x microstepping.
export const width = 55, height = 42;
export const sample = [
  [[5,5],[30.4,5],[30.4,30.4],[5,30.4],[5,5]],
  Array.from({length:33},(_,i)=>[36+i/2,18+5*Math.sin(i*Math.PI/16)])
];
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function motionSettings(settings={}){
  const setting=(name,fallback,min,max)=>{
    const v=settings[name]??fallback;
    if(!Number.isFinite(v)||v<min||v>max)throw Error('Check the plotter setting: '+name);
    return v;
  };
  const lift=setting('penlift',1,1,3);
  if(!Number.isInteger(lift))throw Error('Unknown pen lift.');
  const brushless=lift===3;
  const profile=brushless ? {min:5400,range:7200,sweep:70,base:20,slope:1.28,period:.03}
                          : {min:9855,range:17976,sweep:200,base:45,slope:2.69,period:.24};
  const speedScale=8.6979*25.4/110;
  const drawSpeed=setting('speed_pendown',25,1,110)*speedScale*(settings.const_speed ? 0.4 : 1);
  const travelSpeed=setting('speed_penup',75,1,110)*speedScale;
  const accel=setting('accel',75,1,100)*25.4/100;
  const heights=[setting('pen_pos_up',60,0,100),setting('pen_pos_down',30,0,100)];
  const rates=[setting('pen_rate_raise',75,1,100),setting('pen_rate_lower',50,1,100)];
  const extra=[setting('pen_delay_up',0,-65535,65535),setting('pen_delay_down',0,-65535,65535)];
  const travel=Math.abs(heights[1]-heights[0]);
  const penTimes=rates.map((rate,i)=>Math.min(65535,Math.max(0,Math.floor(
    travel<.9?0:((profile.base+profile.slope*travel)**4+(profile.sweep*travel/rate)**4)**.25)+extra[i])));
  const setup=[...heights.map((h,i)=>`SC,${4+i},${Math.round(profile.min+profile.range*h/100)}`),
    ...rates.map((r,i)=>`SC,${11+i},${Math.round(profile.range*profile.period*r/profile.sweep)}`),
    'SC,8,'+(brushless?1:8)];
  const penCommand=down=>`SP,${down?0:1},${penTimes[Number(down)]}${brushless?',2':''}`;
  return {drawSpeed,travelSpeed,accel,penTimes,setup,penCommand};
}

function* strokes(paths,settings){
  const breaks=new Set(settings.breaks??[]);
  for(let i=0;i<paths.length;i++){
    let path=paths[i];
    if(settings.reordering===0&&!settings.strict_order){
      while(i+1<paths.length&&!breaks.has(i+1) &&
          Math.hypot(path.at(-1)[0]-paths[i+1][0][0],path.at(-1)[1]-paths[i+1][0][1])<=.1524){
        if(path===paths[i])path=path.slice();
        for(const point of paths[++i])path.push(point);
      }
    }
    yield path;
  }
}

function motorSteps([x,y],[nextX,nextY]){
  return [
    Math.round(80*(nextX+nextY))-Math.round(80*(x+y)),
    Math.round(80*(nextX-nextY))-Math.round(80*(x-y))
  ];
}

async function motionQueue(device,delay,now){
  const boardPacesMotion = await device.hasSingleMotionSlot?.();
  let horizon=0;
  async function drain(){
    if (!horizon) return;
    if (boardPacesMotion || device.useGeneralStatus) {
      while (await device.motionBusy()) {
        if (now() > horizon + 2200) throw Error('Plotter motion did not finish. Re-home before plotting again.');
        await delay(10);
      }
      horizon=0;
      return;
    }
    const remaining=horizon-now();
    if(remaining>0)await delay(remaining);
    horizon=0;
  }
  async function enqueue(from,step){
    const [a,b]=motorSteps(from,step.point);
    if(!a&&!b)return;
    // Single-slot controllers pace us by ACK. Other boards get bounded lookahead.
    const wait=horizon-now()-24;
    if(!boardPacesMotion && wait>0)await delay(wait);
    const ms=Math.max(step.ms,Math.ceil(Math.max(Math.abs(a),Math.abs(b))/25));
    await device.command(`SM,${ms},${a},${b}`);
    horizon=Math.max(horizon,now())+ms;
  }
  async function servoDelay(ms){
    if(boardPacesMotion){horizon=now()+ms;await drain();}
    else if(ms)await delay(ms);
  }
  return {enqueue,drain,servoDelay};
}

export async function jog(path,device,profile,down,delay=sleep,now=()=>performance.now()){
  let [pos,end]=path;
  const [a,b]=motorSteps(pos,end);
  if(!a && !b)return;
  const queue=await motionQueue(device,delay,now);
  await device.command('EM,1,1');
  try{
    for(const step of trajectory(path,down?profile.drawSpeed:profile.travelSpeed,profile.accel*(down?40:60),false)){
      await queue.enqueue(pos,step);
      pos=step.point;
    }
    await queue.drain();
  }finally{
    await device.releaseMotors();
  }
}

export async function plot(paths,device,controls,onProgress,delay=sleep,bed=[width,height],settings={},now=()=>performance.now()){
  if(bed.length!==2 || !bed.every(n=>Number.isFinite(n)&&n>0) || !paths.length ||
     paths.some(path=>path.length<2 || path.some(p=>p.length!==2 || !p.every((v,i)=>Number.isFinite(v)&&v>=0&&v<=bed[i]))))
    throw Error('Drawing must fit inside the configured plotter travel.');
  const {drawSpeed,travelSpeed,accel,penTimes,setup,penCommand}=motionSettings(settings);
  let pos=[0,0], down=false, nextPoll=0;
  const queue=await motionQueue(device,delay,now);
  let powered=false;
  async function setPower(enabled){
    if(powered===enabled)return;
    await device.command(enabled?'EM,1,1':'EM,0,0');
    powered=enabled;
    controls.onMotorPower?.(enabled);
  }
  async function pen(value,force=false){
    if(!force&&value===down)return;
    await queue.drain();
    const ms=penTimes[Number(value)];
    await device.command(penCommand(value));
    await queue.servoDelay(ms);
    down=value;
  }
  async function check(){
    if(device.buttonPressed&&now()>=nextPoll){
      if(await device.buttonPressed())controls.stop=true;
      nextPoll=now()+200;
    }
    if(!controls.paused&&!controls.stop)return false;
    await queue.drain();
    const restore=down;await pen(false);
    const wasPowered=powered;
    await setPower(false);
    while(controls.paused&&!controls.stop)await delay(30);
    if(controls.stop)throw Error('Stopped. Return the carriage to home before another plot.');
    if(wasPowered)await setPower(true);
    await pen(restore);return true;
  }
  async function follow(input){
    let points=simplify(input);
    while(points.length>1){
      let restart=false;
      for(const step of trajectory(points,down?drawSpeed:travelSpeed,accel*(down?40:60),down&&settings.const_speed)){
        if(await check()){
          points=simplify([pos].concat(points.slice(step.next)));
          restart=true;break;
        }
        const [x,y]=step.point;
        await queue.enqueue(pos,step);
        pos=step.point;onProgress(x,y,down);
      }
      if(!restart)break;
    }
    await queue.drain();
  }
  await check();
  for(const command of setup)await device.command(command);
  await pen(false,true);await setPower(true);
  for(const path of strokes(paths,settings)){
    await check();
    await follow([pos,path[0]]);await check();await pen(true);
    await follow(path);await pen(false);
  }
  await follow([pos,[0,0]]);
  await setPower(false);
}

// The preview runs in the drawing worker. Use the USB planner's exact motion
// slices and pen delays; estimates do not retain a replay-sized point array.
export function describeMotion(paths,settings,replay=false){
  const {drawSpeed,travelSpeed,accel,penTimes}=motionSettings(settings);
  const segments=[];
  let pos=[0,0],seconds=0,draw=0,total=0,lifts=0;
  function record(point,ms,up){
    const end=seconds+ms/1000;
    if(replay && ms)segments.push([seconds,end,pos,point,up]);
    const length=Math.hypot(point[0]-pos[0],point[1]-pos[1]);
    total+=length;
    if(!up)draw+=length;
    pos=point;seconds=end;
  }
  function move(points,up){
    for(const step of trajectory(simplify(points),up?travelSpeed:drawSpeed,accel*(up?60:40),!up&&settings.const_speed)){
      const [a,b]=motorSteps(pos,step.point);
      record(step.point,a||b?Math.max(step.ms,Math.ceil(Math.max(Math.abs(a),Math.abs(b))/25)):0,up);
    }
  }
  record(pos,penTimes[0],true);
  for(const path of strokes(paths,settings)){
    move([pos,path[0]],true);
    record(pos,penTimes[1],false);
    move(path,false);
    record(pos,penTimes[0],true);lifts++;
  }
  move([pos,[0,0]],true);
  return {seconds,draw:draw/1000,total:total/1000,lifts,segments};
}
