// Shared screen-pixel thresholds for the artwork and graph workspaces.
export const TAP_SLOP=6, DOUBLE_TAP_MS=350, DOUBLE_TAP_RADIUS=24;
export const ZOOM_DOUBLING_DISTANCE=140;
export const tapWindow=key=>key?460:DOUBLE_TAP_MS;
export const tapSlop=key=>key?11:TAP_SLOP;
// iOS can deliver the start of an app-switch swipe before claiming the gesture.
export function startsInHomeIndicator(event){
  if(event.pointerType!=='touch' || !/iPhone/.test(navigator.userAgent))return false;
  const inset=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom')) || 0;
  const viewport=window.visualViewport;
  const bottom=viewport?viewport.offsetTop+viewport.height:window.innerHeight;
  return event.clientY>=bottom-Math.max(24,inset+16);
}
export function secondDragKind(dx,dy){
  const distance=Math.hypot(dx,dy);
  if(distance<16)return null;
  const angle=Math.atan2(Math.abs(dx),Math.abs(dy))*180/Math.PI;
  if(angle>=35)return 'marquee';
  return angle<=20 || distance>=28?'touch-zoom':null;
}

// Margin on each side of the fitted content in either workspace.
export const CONTENT_FIT_MARGIN=0.045;

// Compose trackpad deltas in screen coordinates so moving the pinch center or
// mixing a scroll and a pinch in one display frame keeps their original order.
export const TRACKPAD_PINCH_GAIN=1.5;
let scrollInput='auto';
export function setScrollInput(value){
  scrollInput=['mouse','trackpad'].includes(value)?value:'auto';
}
export function trackpadFrames(apply,panNow,finishPan){
  let frame=null,pending=null,panned=false;
  function cancel(){cancelAnimationFrame(frame);frame=null;pending=null;panned=false;}
  function flush(){
    const change=pending,settle=panned;cancel();
    if(change)apply(change);
    else if(settle)finishPan();
  }
  function queue(x,y,factor,dx=0,dy=0){
    if(!Number.isFinite(factor) || factor<=0)return;
    pending??={x,y,factor:1,dx:0,dy:0};
    pending.dx=pending.dx*factor+(x-pending.x)*(1-factor)+dx;
    pending.dy=pending.dy*factor+(y-pending.y)*(1-factor)+dy;
    pending.factor*=factor;
    if(frame===null)frame=requestAnimationFrame(flush);
  }
  function wheel(e){
    if(e.ctrlKey || e.deltaMode!==0){
      const gain=e.ctrlKey && e.deltaMode===0?TRACKPAD_PINCH_GAIN:1;
      queue(e.clientX,e.clientY,Math.exp(-e.deltaY*.01*gain));
    }else if(e.deltaY!==0 && (scrollInput==='mouse' ||
        (scrollInput==='auto' && Math.abs(e.deltaX)<=Math.abs(e.deltaY)*.1))){
      // Remote wheels can send arbitrary pixel distances and slight sideways drift.
      // Trackpad mode preserves vertical two-finger panning for identical events.
      queue(e.clientX,e.clientY,Math.exp(-Math.max(-600,Math.min(600,e.deltaY))*.0018));
    }else{
      pan(e);
    }
  }
  function pan(e){
    if(!pending && panNow(-e.deltaX,-e.deltaY)){
      // Move content on input. Settle bounds and floating controls once per frame.
      panned=true;
      if(frame===null)frame=requestAnimationFrame(flush);
    }else queue(e.clientX,e.clientY,1,-e.deltaX,-e.deltaY);
  }
  function pinch(e,ratio){queue(e.clientX,e.clientY,ratio**TRACKPAD_PINCH_GAIN);}
  return {wheel,pinch,flush,cancel};
}
