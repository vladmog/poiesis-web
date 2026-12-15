// Each viewport owns its flight so the two Fit controls can run independently.
export function fitMotion(){
  let frame=0;
  function stop(){
    cancelAnimationFrame(frame);
    frame=0;
  }
  function run(start,end,animate,paint){
    stop();
    const keys=Object.keys(end);
    if(!animate || matchMedia('(prefers-reduced-motion: reduce)').matches ||
       keys.every(key=>start[key]===end[key])){
      paint(end);
      return;
    }
    const began=performance.now();
    function tick(now){
      const progress=Math.min(1,Math.max(0,(now-began)/220));
      if(progress===1){frame=0;paint(end);return;}
      const remaining=(1-progress)**3;
      const pose={};
      for(const key of keys)pose[key]=end[key]+(start[key]-end[key])*remaining;
      paint(pose);
      frame=requestAnimationFrame(tick);
    }
    frame=requestAnimationFrame(tick);
  }
  return {run,stop,active:()=>!!frame};
}
