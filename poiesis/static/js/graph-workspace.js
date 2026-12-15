import {fitMotion} from './fit-motion.js';
// A camera over document coordinates; node positions belong to the definition.
import {startsInHomeIndicator,CONTENT_FIT_MARGIN,trackpadFrames,DOUBLE_TAP_RADIUS,tapWindow,tapSlop,secondDragKind,ZOOM_DOUBLING_DISTANCE} from './navigation-gestures.js';

export function graphWorkspace(view, plane, onMove, connect, groups, selectedId, selectCard, openPicker) {
  const camera={x:16,y:16,k:1};
  const safe=view.parentElement.querySelector('#vg-safe-frame');
  const header=safe.querySelector('header'),overlays=safe.querySelector('.vg-overlays');
  const flight=fitMotion();
  let fitted=false;
  const fingers=new Map();
  let gesture=null;
  function transformPlane(){
    plane.style.transform='translate('+camera.x+'px,'+camera.y+'px) scale('+camera.k+')';
  }
  function paint(){
    transformPlane();groups.positionSelection();
  }
  function point(x,y){
    const r=view.getBoundingClientRect();
    return [(x-r.left-camera.x)/camera.k,(y-r.top-camera.y)/camera.k];
  }
  function centeredPosition(card){
    const viewport=view.getBoundingClientRect(),bounds=card.getBoundingClientRect();
    return point(viewport.left+(viewport.width-bounds.width)/2,
      viewport.top+(viewport.height-bounds.height)/2);
  }
  function zoom(factor,x,y){
    flight.stop();fitted=false;
    const p=point(x,y),k=Math.max(.24,Math.min(2.5,camera.k*factor));
    camera.x+=(camera.k-k)*p[0];camera.y+=(camera.k-k)*p[1];camera.k=k;paint();
  }
  function frame(animate=false){
    fitted=true;
    const viewport=view.getBoundingClientRect(),safeBox=safe.getBoundingClientRect();
    if(!viewport.width || !viewport.height)return;
    const left=safeBox.left-viewport.left+12,right=safeBox.right-viewport.left-12;
    const top=header.getBoundingClientRect().bottom-viewport.top+8;
    const bottom=overlays.getBoundingClientRect().top-viewport.top-8;
    if(right<=left || bottom<=top)return;
    const cards=[...plane.querySelectorAll('.vg-card,.vg-group')];
    function fitTo(target){
      flight.run({...camera},target,animate,pose=>{Object.assign(camera,pose);paint();});
    }
    if(!cards.length){fitTo({x:16,y:16,k:1});return;}
    const l=Math.min(...cards.map(n=>n.offsetLeft)),t=Math.min(...cards.map(n=>n.offsetTop));
    const r=Math.max(...cards.map(n=>n.offsetLeft+n.offsetWidth)),b=Math.max(...cards.map(n=>n.offsetTop+n.offsetHeight));
    const padding=1+2*CONTENT_FIT_MARGIN;
    const k=Math.min(1,(right-left)/(padding*Math.max(1,r-l)),(bottom-top)/(padding*Math.max(1,b-t)));
    fitTo({x:(left+right-(l+r)*k)/2,y:(top+bottom-(t+b)*k)/2,k});
  }
  let resizing=false;
  // Measure the two camera poses once. Fitting independently to each intermediate
  // width can change which dimension limits the fit halfway through the motion.
  function resizeBetween(before,resize){
    const start={...camera};
    resize();
    const after=view.getBoundingClientRect();
    if(fitted)frame();
    else pan((after.width-before.width)/2,(after.height-before.height)/2);
    const end={...camera};
    resizing=true;
    return progress=>{
      for(const key of ['x','y','k'])camera[key]=start[key]+(end[key]-start[key])*progress;
      paint();
    };
  }
  function finishResize(){resizing=false;}
  const layoutObserver=new ResizeObserver(entries=>{
    if(resizing)return;
    if(!fitted){groups.positionSelection();return;}
    if(entries.some(entry=>entry.target!==overlays)){frame();return;}
    // Opening a tool may cover ink. Closing it should keep pointer targets steady.
    const limit=overlays.getBoundingClientRect().top;
    if([...plane.querySelectorAll('.vg-card,.vg-group')].some(el=>el.getBoundingClientRect().bottom>limit))frame();
  });
  for(const surface of [view,safe,header,overlays])layoutObserver.observe(surface);
  function pose(){
    const [a,b]=fingers.values();
    return [(a[0]+b[0])/2,(a[1]+b[1])/2,Math.hypot(a[0]-b[0],a[1]-b[1])];
  }
  let lastTap=null,suppressClick=false,safariScale=0;
  function pan(dx,dy){if(!dx && !dy)return;flight.stop();fitted=false;camera.x+=dx;camera.y+=dy;paint();}
  function preserveCenter(resize){
    const before=view.getBoundingClientRect();
    resize();
    if(fitted){frame();return;}
    const after=view.getBoundingClientRect();
    pan((after.width-before.width)/2,(after.height-before.height)/2);
  }
  function reveal(el){
    const viewBox=view.getBoundingClientRect(),box=el.getBoundingClientRect();
    function shift(start,end,low,high){
      if(start<low || end-start>high-low)return low-start;
      return Math.min(0,high-end);
    }
    pan(shift(box.left,box.right,viewBox.left+6,viewBox.right-6),
      shift(box.top,box.bottom,viewBox.top+48,viewBox.bottom-48));
  }
  const trackpad=trackpadFrames(({x,y,factor,dx,dy})=>{
    flight.stop();fitted=false;
    if(factor!==1){
      const viewport=view.getBoundingClientRect(),px=x-viewport.left,py=y-viewport.top;
      const k=Math.max(.24,Math.min(2.5,camera.k*factor)),ratio=k/camera.k;
      camera.x=px+(camera.x-px)*ratio;camera.y=py+(camera.y-py)*ratio;
      camera.k=k;
    }
    camera.x+=dx;camera.y+=dy;paint();
  },(dx,dy)=>{
    flight.stop();fitted=false;camera.x+=dx;camera.y+=dy;transformPlane();return true;
  },groups.positionSelection);
  view.addEventListener('wheel',e=>{
    e.preventDefault();
    if(safariScale)return;
    trackpad.wheel(e);
  },{passive:false});
  view.addEventListener('gesturestart',e=>{e.preventDefault();safariScale=e.scale || 1;},{passive:false});
  view.addEventListener('gesturechange',e=>{
    e.preventDefault();if(!fingers.size && safariScale)trackpad.pinch(e,e.scale/safariScale);
    safariScale=e.scale;
  },{passive:false});
  view.addEventListener('gestureend',()=>{safariScale=0;});
  view.oncontextmenu=e=>e.preventDefault();
  // Card controls own their gestures. Only grips and card backgrounds can pick members.
  const controlSelector='button:not([data-grip]):not([data-group-grip]),input,textarea,select,summary,label';
  view.addEventListener('click',e=>{
    if(suppressClick && e.detail!==0){e.preventDefault();e.stopPropagation();return;}
    if(groups.picking() && !e.target.closest('#vg-selection-move') && e.target.closest(controlSelector))groups.reset();
  },true);
  function moveNode(g,dx,dy,done){
    onMove(g.item,dx/camera.k,dy/camera.k,done,g.moveSelection);
  }
  view.addEventListener('pointerdown',e=>{
    if(startsInHomeIndicator(e))e.stopImmediatePropagation();
  },{capture:true});
  view.onpointerdown=e=>{
    if(flight.active()){flight.stop();fitted=false;}
    trackpad.flush();
    if(e.button!==0 && e.button!==2)return;
    if(gesture && (e.pointerType!=='touch' || gesture.pointerType!=='touch'))return;
    suppressClick=false;
    const touch=e.pointerType==='touch', secondary=e.button===2;
    const multi=e.shiftKey || (/Mac|iPhone|iPad|iPod/i.test(navigator.platform)?e.metaKey:e.ctrlKey);
    const control=e.target.closest(controlSelector);
    const picking=!control && (groups.picking() || multi);
    const grip=e.target.closest('[data-grip],[data-group-grip]'),port=e.target.closest('[data-out]');
    const item=e.target.closest('[data-id]')?.dataset.id;
    const moveHandle=e.target.closest('#vg-selection-move');
    const moveSelection=!!moveHandle || picking && !multi && !groups.editingMembers() && groups.isPicked(item);
    if(touch && fingers.size){
      if(gesture?.type==='node' && gesture.started)moveNode(gesture,0,0,true);
      fingers.set(e.pointerId,[e.clientX,e.clientY]);view.setPointerCapture(e.pointerId);
      groups.clearBox();gesture={type:'pinch',pointerType:'touch'};lastTap=null;suppressClick=true;return;
    }
    if(!secondary && control && !port && !moveHandle){lastTap=null;return;}
    const second=lastTap && lastTap.item===item && lastTap.pointerType===e.pointerType && e.timeStamp-lastTap.time<=tapWindow(lastTap.item) &&
      Math.hypot(e.clientX-lastTap.x,e.clientY-lastTap.y)<=DOUBLE_TAP_RADIUS;
    let type;
    if(secondary)type='pan';
    else if(port && !picking)type='wire';
    else if(moveSelection)type='node';
    else if(grip && !picking && (!touch || (second && lastTap.item===item)))type='node';
    else if(touch)type=second?'choose-direction':'pan';
    else type='marquee';
    const target=!picking && !secondary && (grip || port) || view;
    target.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId,[e.clientX,e.clientY]);
    gesture={type,grip,port,item,multi,picking,moveSelection,secondary,second,pointerType:e.pointerType,
      x:e.clientX,y:e.clientY,time:e.timeStamp,started:false};
    lastTap=null;
    if(type==='marquee' || secondary || (second && !item))e.preventDefault();
  };
  view.onpointermove=e=>{
    if(!fingers.has(e.pointerId) || !gesture)return;
    const g=gesture,previous=fingers.get(e.pointerId);
    const old=fingers.size===2?pose():null;
    fingers.set(e.pointerId,[e.clientX,e.clientY]);
    if(g.type==='pinch'){
      if(!old)return;
      const [x,y,d]=pose();
      if(old[2]>2)zoom(d/old[2],old[0],old[1]);
      pan(x-old[0],y-old[1]);return;
    }
    if(g.type==='idle')return;
    const totalX=e.clientX-g.x,totalY=e.clientY-g.y;
    if(g.type==='choose-direction'){
      const kind=secondDragKind(totalX,totalY);if(!kind)return;g.type=kind;
    }
    const slop=g.type==='node' || g.type==='wire'?4:tapSlop(g.item);
    if(!g.started && Math.hypot(totalX,totalY)<=slop)return;
    const dx=g.started?e.clientX-previous[0]:totalX,dy=g.started?e.clientY-previous[1]:totalY;
    g.started=true;suppressClick=true;
    if(g.type==='pan')pan(dx,dy);
    else if(g.type==='touch-zoom')zoom(2**(dy/ZOOM_DOUBLING_DISTANCE),g.x,g.y);
    else if(g.type==='marquee')groups.box(point(g.x,g.y),point(e.clientX,e.clientY));
    else if(g.type==='node')moveNode(g,dx,dy,false);
  };
  function end(e){
    if(!fingers.delete(e.pointerId) || !gesture)return;
    const g=gesture,up=e.type==='pointerup';
    if(g.type==='pinch' || g.type==='idle'){
      gesture=fingers.size?{type:'idle',pointerType:'touch'}:null;return;
    }
    gesture=null;
    if(g.type==='node' && g.started)moveNode(g,0,0,true);
    if(up && g.started && g.type==='wire'){
      const input=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-in]');
      if(input){if(groups.picking())groups.reset();connect(g.port,input);}
    }
    if(up && g.started && g.type==='marquee'){groups.finishBox(g.multi,selectedId());view.focus({preventScroll:true});}
    groups.clearBox();
    if(!up || g.started || g.secondary || (g.moveSelection && !g.item))return;
    if(!g.item && !g.picking && g.second && e.timeStamp-g.time<=tapWindow(null)){
      suppressClick=true;openPicker(point(e.clientX,e.clientY),[e.clientX,e.clientY]);return;
    }
    if(!g.second && e.timeStamp-g.time<=tapWindow(g.item))
      lastTap={pointerType:g.pointerType,x:e.clientX,y:e.clientY,time:e.timeStamp,item:g.item};
    if(g.picking && g.item){groups.pick(g.item,g.multi,selectedId());suppressClick=true;}
    else if(g.item && !g.grip && !g.port && !g.picking)selectCard(g.item);
    else if(!g.item && !g.second && !groups.editingMembers())groups.clearSelection();
  }
  view.onpointerup=view.onpointercancel=end;
  function resetGestures(){
    flight.stop();trackpad.cancel();gesture=null;fingers.clear();lastTap=null;suppressClick=false;safariScale=0;groups.clearBox();
  }
  view.addEventListener('lostpointercapture',e=>{if(fingers.has(e.pointerId))end(e);});
  window.addEventListener('blur',resetGestures);
  paint();
  function centerCard(card){
    flight.stop();fitted=false;
    camera.k=Math.max(.1,Math.min(1,(view.clientWidth-24)/card.offsetWidth,(view.clientHeight-24)/card.offsetHeight));
    camera.x=view.clientWidth/2-(card.offsetLeft+card.offsetWidth/2)*camera.k;
    camera.y=view.clientHeight/2-(card.offsetTop+card.offsetHeight/2)*camera.k;
    paint();
  }
  return {frame,resizeBetween,finishResize,reveal,preserveCenter,centerCard,centeredPosition,point,zoom,resetGestures,scale:()=>camera.k};
}
