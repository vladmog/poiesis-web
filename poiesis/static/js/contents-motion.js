import {beginPaneMotion,afterPaneMotion} from './pane-motion.js';
// Measure both layouts so the tree can slide over a phone canvas or push
// neighboring panes aside, using the same clock for the artwork and controls.
import {canvasControls,controlCenters,moveControls} from './pane-controls.js';
import {refreshScale} from './stage.js';

let cancel;
export function stopContentsMotion(){cancel?.();}

export function changeContents(change){
  return afterPaneMotion('graph',()=>animateContents(change));
}

function animateContents(change){
  if(matchMedia('(prefers-reduced-motion: reduce)').matches){
    stopContentsMotion();
    change();
    return;
  }
  const rail=document.getElementById('rail'), toggle=document.getElementById('btn-objects');
  const panes=['stage-col','visual-graph','inspector'].map(id=>document.getElementById(id));
  const bounds=()=>panes.map(el=>el.getBoundingClientRect());
  const controls=()=>controlCenters(new Set([...canvasControls(),toggle,
    ...document.querySelectorAll('#visual-graph header > *, #visual-graph footer > *')]));
  const before=bounds(), oldRail=rail.getBoundingClientRect(), startControls=controls();
  stopContentsMotion();
  change();
  const open=toggle.getAttribute('aria-expanded')==='true';
  const after=bounds(), endControls=controls();
  const moving=[...startControls.keys()].filter(el=>endControls.has(el));
  const tree=open?rail.getBoundingClientRect():oldRail;
  if(!tree.width)return;
  // On exit the layout is already interactive. Keep the departing rail in
  // its last screen rectangle until it has cleared the left edge.
  const railStyle=rail.style.cssText;
  rail.style.animation='none';
  let toggleSlot;
  const dock=document.getElementById('tree-toggle-dock');
  if(!open){
    // Keep the real button above the moving rail even when the canvas clips
    // its toolbar. Reserve its normal space until it returns to the toolbar.
    const button=toggle.getBoundingClientRect();
    toggleSlot=document.createElement('span');
    toggleSlot.style.flex='0 0 '+button.width+'px';
    toggle.before(toggleSlot);
    const focused=document.activeElement===toggle;
    dock.append(toggle);
    if(focused)toggle.focus({preventScroll:true});
    Object.assign(dock.style,{position:'fixed',zIndex:116,left:button.left+'px',
      top:button.top+'px',height:button.height+'px'});
    rail.setAttribute('data-departing','');
    Object.assign(rail.style,{left:(tree.right-tree.width)+'px',top:tree.top+'px',
      width:tree.width+'px',height:tree.height+'px'});
    rail.inert=true;
  }
  const startX=open?(oldRail.width?oldRail.right-tree.right:-tree.right):0;
  const endX=open?0:-tree.right;
  const changes=[];
  for(const [i,el] of panes.entries()){
    if(!before[i].width || !after[i].width)continue;
    for(const [edge,property,sign] of [['left','marginLeft',1],['right','marginRight',-1],
      ['top','marginTop',1],['bottom','marginBottom',-1]]){
      const delta=(before[i][edge]-after[i][edge])*sign;
      if(Math.abs(delta)>.01)changes.push({el,property,delta,base:parseFloat(getComputedStyle(el)[property])||0});
    }
  }
  const stage=panes[0];
  stage.style.visibility='visible';
  const canvasResizes=changes.some(c=>c.el===stage);
  const finish=beginPaneMotion('contents');
  let frame;
  cancel=()=>{
    cancelAnimationFrame(frame);
    for(const {el,property} of changes)el.style[property]='';
    for(const el of moving)el.style.translate='';
    stage.style.visibility='';
    if(toggleSlot){
      if(toggle.parentElement===dock){
        const focused=document.activeElement===toggle;
        toggleSlot.replaceWith(toggle);
        if(focused)toggle.focus({preventScroll:true});
      }
      else toggleSlot.remove();
      for(const prop of ['position','zIndex','left','top','height'])dock.style[prop]='';
    }
    rail.removeAttribute('data-departing');
    rail.style.cssText=railStyle;
    rail.inert=false;
    cancel=null;
    finish();
  };
  const started=performance.now();
  function draw(now){
    const time=Math.max(0,Math.min(1,(now-started)/180)), remaining=(1-time)**3;
    rail.style.transform='translateX('+(endX+(startX-endX)*remaining)+'px)';
    for(const {el,property,delta,base} of changes)el.style[property]=(base+delta*remaining)+'px';
    if(canvasResizes)refreshScale();
    moveControls(moving,startControls,endControls,1-remaining);
    if(time<1)frame=requestAnimationFrame(draw);
    else cancel();
  }
  draw(started);
}
