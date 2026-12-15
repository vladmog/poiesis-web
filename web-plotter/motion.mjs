import {simplify,trajectory} from './trajectory.mjs';
// Millimetres in paper space. EBB EM,1,1 selects 16x microstepping.
export const width = 55, height = 42;
export const sample = [
  [[5,5],[30.4,5],[30.4,30.4],[5,30.4],[5,5]],
  Array.from({length:33},(_,i)=>[36+i/2,18+5*Math.sin(i*Math.PI/16)])
];
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function plot(paths,device,controls,onProgress,delay=sleep,bed=[width,height],settings={},now=()=>performance.now()){
  if(bed.length!==2 || !bed.every(n=>Number.isFinite(n)&&n>0) || !paths.length ||
     paths.some(path=>path.length<2 || path.some(p=>p.length!==2 || !p.every((v,i)=>Number.isFinite(v)&&v>=0&&v<=bed[i]))))
    throw Error('Drawing must fit inside the configured plotter travel.');
  const setting=(name,fallback,min,max)=>{
    const v=settings[name]??fallback;
    if(!Number.isFinite(v)||v<min||v>max)throw Error('Check the plotter setting: '+name);
    return v;
  };
  if(settings.penlift===3)throw Error('This USB driver requires the standard pen servo.');
  const speedScale=8.6979*25.4/110;
  const drawSpeed=setting('speed_pendown',25,1,110)*speedScale*(settings.const_speed ? 0.4 : 1);
  const travelSpeed=setting('speed_penup',75,1,110)*speedScale;
  const accel=setting('accel',75,1,100)*25.4/100;
  const heights=[setting('pen_pos_up',60,0,100),setting('pen_pos_down',30,0,100)];
  const rates=[setting('pen_rate_raise',75,1,100),setting('pen_rate_lower',50,1,100)];
  const extra=[setting('pen_delay_up',0,-65535,65535),setting('pen_delay_down',0,-65535,65535)];
  const travel=Math.abs(heights[1]-heights[0]);
  const penTimes=rates.map((rate,i)=>Math.min(65535,Math.max(0,Math.floor(
    travel<.9?0:((45+2.69*travel)**4+(200*travel/rate)**4)**.25)+extra[i])));
  let pos=[0,0], down=false, horizon=0, nextPoll=0;
  const boardPacesMotion = await device.hasSingleMotionSlot?.();
  async function drain(){
    if (!horizon) return;
    if (boardPacesMotion) {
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
  async function pen(value,force=false){
    if(!force&&value===down)return;
    await drain();
    const ms=penTimes[Number(value)];
    await device.command('SP,'+(value?'0':'1')+','+ms);
    if(boardPacesMotion){horizon=now()+ms;await drain();}
    else if(ms)await delay(ms);
    down=value;
  }
  async function check(){
    if(device.buttonPressed&&now()>=nextPoll){
      if(await device.buttonPressed())controls.stop=true;
      nextPoll=now()+200;
    }
    if(!controls.paused&&!controls.stop)return false;
    await drain();
    const restore=down;await pen(false);
    while(controls.paused&&!controls.stop)await delay(30);
    if(controls.stop)throw Error('Stopped. Return the carriage to home before another plot.');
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
        const a=Math.round(80*(x+y))-Math.round(80*(pos[0]+pos[1]));
        const b=Math.round(80*(x-y))-Math.round(80*(pos[0]-pos[1]));
        if(a||b){
          // Bound queued motion while allowing the next command to arrive
          // before the previous one finishes. Include ACK latency conservatively.
          const wait=horizon-now()-24;
          // With one board slot, the next ACK arrives when another move fits.
          // The controller clocks the stroke even while the host tab is hidden.
          if(!boardPacesMotion && wait>0)await delay(wait);
          const ms=Math.max(step.ms,Math.ceil(Math.max(Math.abs(a),Math.abs(b))/25));
          await device.command(`SM,${ms},${a},${b}`);
          horizon=Math.max(horizon,now())+ms;
        }
        pos=step.point;onProgress(x,y,down);
      }
      if(!restart)break;
    }
    await drain();
  }
  await check();
  for(const [i,h] of heights.entries())await device.command(`SC,${4+i},${Math.round(9855+17976*h/100)}`);
  for(const [i,r] of rates.entries())await device.command(`SC,${11+i},${Math.round(17976*.24*r/200)}`);
  await pen(false,true);await device.command('EM,1,1');
  const breaks=new Set(settings.breaks??[]);
  for(let i=0;i<paths.length;i++){
    await check();
    let path=paths[i];
    if(settings.reordering===0&&!settings.strict_order){
      while(i+1<paths.length&&!breaks.has(i+1) &&
          Math.hypot(path.at(-1)[0]-paths[i+1][0][0],path.at(-1)[1]-paths[i+1][0][1])<=.1524){
        if(path===paths[i])path=path.slice();
        for(const point of paths[++i])path.push(point);
      }
    }
    await follow([pos,path[0]]);await check();await pen(true);
    await follow(path);await pen(false);
  }
  await follow([pos,[0,0]]);
  await device.command('EM,0,0');
}
