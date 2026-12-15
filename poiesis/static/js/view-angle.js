// The highlighted side names the side of the shape after the camera turns.
// Normalize winding so imported shapes and folding-net faces agree on inside.
import {$, el} from './api.js';
import {state, editingPieces} from './store.js';
import {map, plannedAreaOffset} from './canvas-tools.js';
import * as stage from './stage.js';

const sides = {top:0, right:90, bottom:180, left:270};
const actions = [
  ['top','Align edge to top'], ['right','Align edge to right'],
  ['turn','Turn view 90° clockwise'],
  ['y','Reflect view angle across Y'], ['bottom','Align edge to bottom'],
  ['left','Align edge to left'], ['origin','Align object to project axes'], ['quarter','Turn object 90° clockwise'],
];

function outlines() {
  if (stage.stageName() !== 'machine') return [];
  const areas = new Map(state.areas.map(a => [a.id,a]));
  const shapes = state.areas.filter(a=>a.quad).map(a=>({points:a.boundary?.length?a.boundary:a.quad, frame:a.quad}));
  const pieces = new Map(editingPieces().map(p=>[p.artwork,p]));
  for (const art of state.artworks) {
    const piece = pieces.get(art.id), parent = areas.get(art.area)?.quad;
    let frame = piece?.effect_quad;
    if (frame) {
      const delta = plannedAreaOffset(piece);
      if (delta) frame = frame.map(([x,y])=>[x+delta[0],y+delta[1]]);
    } else if (parent && art.canvas_frame) frame = art.canvas_frame.map(uv=>map(parent,...uv));
    if (frame) shapes.push({points:frame,frame});
  }
  return shapes;
}

function edgesOf(points) {
  const area = points.reduce((sum,[x,y],i)=>{
    const [bx,by]=points[(i+1)%points.length];
    return sum+x*by-y*bx;
  },0);
  return points.map((a,i)=>{
    const b=points[(i+1)%points.length];
    return area<0?[b,a]:[a,b];
  }).filter(([a,b])=>Math.hypot(b[0]-a[0],b[1]-a[1])>1e-8);
}

function icon(action) {
  const svg=el('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.6,'aria-hidden':'true'});
  if (action in sides) {
    const g=el('g',{transform:'rotate('+sides[action]+' 12 12)'});
    g.append(el('path',{d:'M7 4h10l5 8-5 8H7l-5-8Z',opacity:0.55}),
      el('path',{d:'M7 4h10','stroke-width':3.8}));
    svg.append(g);
  } else if (action==='turn') {
    const degrees=el('text',{x:14,y:18,'text-anchor':'middle','font-family':'sans-serif',
      'font-size':11,'font-weight':700,fill:'currentColor',stroke:'none'});
    degrees.textContent='90°';
    svg.append(el('path',{d:'M3 21V10a6 6 0 0 1 6-6h12m-4-3 4 3-4 4'}),degrees);
  } else {
    const g=el('g',{transform:'rotate(90 12 12)'});
    g.append(el('path',{d:'M2 12h20','stroke-dasharray':'3 2'}),
      el('path',{d:'m6 11 10-8m-4 0h4v4M6 13l10 8m-4 0h4v-4'}));
    svg.append(g);
  }
  return svg;
}

export function wireViewAngle() {
  const trigger=$('view-angle');
  const picker=document.createElement('div');
  picker.id='view-angle-picker'; picker.hidden=true;
  const guides=el('svg',{'aria-hidden':'true'});
  const trace=el('path',{class:'angle-guides'}), highlight=el('path',{class:'angle-target'});
  guides.append(trace,highlight);
  picker.tabIndex=-1;
  const options=document.createElement('div');
  options.setAttribute('role','group'); options.setAttribute('aria-label','View orientation');
  const hint=document.createElement('output');
  picker.append(guides,options,hint);
  document.body.append(picker);
  let side='bottom', edges=[], target=null, tracking=null;
  let objectAction=null, scrub=null, firstTap=null, lastPenUp=-Infinity;
  const buttons=actions.map(([id,label])=>{
    const b=document.createElement('button');
    b.type='button'; b.dataset.angle=id; b.title=label; b.setAttribute('aria-label',label);
    if(id==='origin' || id==='quarter') b.textContent=id==='origin'?'0°':'↻90°';
    else b.append(icon(id));
    options.append(b);
    b.onclick=e=>{if (!e.detail) choose(id);};
    return b;
  });

  function cancelPendingTap() {
    clearTimeout(firstTap?.timer);
    firstTap=null;
  }
  function close() {
    cancelPendingTap();
    picker.hidden=true; trigger.setAttribute('aria-expanded','false');
    tracking=null; edges=[]; target=null; objectAction=null;
  }
  function choose(id) {
    if(objectAction){const apply=objectAction;close();apply(id);return;}
    if (id in sides) {
      side=id; options.hidden=true; picker.focus({preventScroll:true}); hint.textContent='Pick an edge to align to '+id;
      return;
    }
    const angle=stage.viewRotation();
    if(id==='turn'){
      stage.setViewAngle(angle+90);
      open(); // Reproject edge guides into the new view for the next action.
      return;
    }
    // View angles describe the heading of project up (zero lies on the Y axis).
    stage.setViewAngle(-angle);
    close();
  }
  function open(anchor=trigger, apply=null) {
    cancelPendingTap();
    objectAction=apply;
    const shapes=apply?[]:outlines(), worldEdges=shapes.flatMap(s=>edgesOf(s.points));
    const angled=worldEdges.some(([[x,y],[u,v]])=>Math.min(Math.abs(u-x),Math.abs(v-y))>1e-6)
      || shapes.some(({frame:[a,b]})=>Math.abs(b[1]-a[1])>1e-6 || b[0]<a[0]);
    const matrix=document.querySelector('#preview .stage-scene')?.getScreenCTM();
    edges=angled && matrix ? worldEdges.map(([a,b])=>{
      const [p,q]=[a,b].map(v=>new DOMPoint(...v).matrixTransform(matrix));
      return {p,q,angle:Math.atan2(b[1]-a[1],b[0]-a[0])*180/Math.PI,
        path:'M'+p.x+' '+p.y+'L'+q.x+' '+q.y};
    }):[];
    side='bottom'; target=null; options.hidden=false; picker.hidden=false;
    trigger.setAttribute('aria-expanded',String(!apply));
    options.setAttribute('aria-label',apply?'Object rotation':'View orientation');
    trace.setAttribute('d',edges.map(e=>e.path).join('')); highlight.removeAttribute('d');
    // Leave a hole over the actual readout so Pencil, touch and mouse still
    // reach its native gesture handler while the rest of the overlay is modal.
    const {left:l,right:rgt,top:t,bottom:b}=trigger.getBoundingClientRect();
    picker.style.clipPath='polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,'+
      l+'px '+t+'px,'+l+'px '+b+'px,'+rgt+'px '+b+'px,'+rgt+'px '+t+'px,'+l+'px '+t+'px)';
    const r=anchor.getBoundingClientRect(), viewport=$('preview').getBoundingClientRect();
    Object.assign(guides.style,{clipPath:'inset('+viewport.top+'px '+(innerWidth-viewport.right)+'px '+(innerHeight-viewport.bottom)+'px '+viewport.left+'px)'});
    const visible=buttons.filter(b=>{
      const id=b.dataset.angle, object=id==='origin' || id==='quarter';
      b.hidden=object!==!!apply || (id in sides && !edges.length);
      return !b.hidden;
    });
    const radius=visible.length>3?104:58;
    const inward=r.left+r.width/2>innerWidth/2?-1:1;
    const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
    const cx=clamp(r.left+r.width/2,24+(inward<0?radius:0),innerWidth-24-(inward>0?radius:0));
    const cy=clamp(r.top+r.height/2,radius+26,innerHeight-radius-48);
    visible.forEach((b,i)=>{
      const theta=visible.length===1?0:(i/(visible.length-1)-.5)*(apply?1.6:Math.PI);
      b.style.left=(cx+inward*radius*Math.cos(theta))+'px';
      b.style.top=(cy+radius*Math.sin(theta))+'px';
      b.removeAttribute('aria-pressed'); b.classList.remove('hovered');
    });
    hint.style.left=clamp(cx+inward*radius/2,110,innerWidth-110)+'px';
    hint.style.top=(cy+radius+25)+'px';
    hint.textContent=apply?'Rotate selection':edges.length?'Choose a side or drag to an edge':'Rotate view';
    if(apply)visible[0].focus({preventScroll:true});
  }
  function probe(x,y) {
    const b=document.elementFromPoint(x,y)?.closest('[data-angle]');
    for(const option of buttons) option.classList.toggle('hovered',b===option);
    if (b) {
      hint.textContent=b.title;
      if (b.dataset.angle in sides) {
        side=b.dataset.angle;
        for(const option of buttons)option.setAttribute('aria-pressed',String(option===b));
      }
    }
    target=null;
    const r=$('preview').getBoundingClientRect();
    if(!b && x>=r.left && x<=r.right && y>=r.top && y<=r.bottom){
      let best=20;
      for(const edge of edges){
        const {p,q}=edge, dx=q.x-p.x, dy=q.y-p.y;
        const t=Math.max(0,Math.min(1,((x-p.x)*dx+(y-p.y)*dy)/(dx*dx+dy*dy)));
        const d=Math.hypot(x-p.x-t*dx,y-p.y-t*dy);
        if(d<best){best=d;target=edge;}
      }
      if(edges.length) hint.textContent='Align edge to '+side;
    }
    highlight.setAttribute('d',target?.path || '');
    return b?.dataset.angle;
  }
  function startScrub(e,secondTap=false) {
    e.preventDefault();trigger.setPointerCapture(e.pointerId);
    scrub={id:e.pointerId,y:e.clientY,angle:stage.viewRotation(),drag:false,secondTap,
      peekTimer:secondTap?null:setTimeout(()=>trigger.classList.add('held'),200)};
  }
  picker.onpointerdown=e=>{
    if(!e.isPrimary || e.button!==0)return;
    e.preventDefault();
    tracking=e.pointerId;
    picker.setPointerCapture(e.pointerId);
  };
  trigger.onpointerdown=e=>{
    if(scrub || (!e.isPrimary && e.pointerType!=='pen') || e.button!==0)return;
    const second=firstTap?.type===e.pointerType && Math.hypot(e.clientX-firstTap.x,e.clientY-firstTap.y)<=24;
    cancelPendingTap();
    startScrub(e,second);
  };
  trigger.onpointermove=e=>{
    if(scrub?.id!==e.pointerId)return;
    const delta=e.clientY-scrub.y;
    if(!scrub.drag && Math.abs(delta)>(e.pointerType==='pen'?9:5)){
      scrub.drag=true;
      if(!picker.hidden)close();
      clearTimeout(scrub.peekTimer);
      trigger.classList.add('held');
    }
    if(scrub.drag)stage.setViewAngle(scrub.angle+delta*.5);
  };
  trigger.onpointerup=e=>{
    if(scrub?.id!==e.pointerId)return;
    if(e.pointerType==='pen')lastPenUp=performance.now();
    if(!scrub.drag){
      if(scrub.secondTap){close();stage.setViewAngle(0);}
      else {
        firstTap={x:e.clientX,y:e.clientY,type:e.pointerType,timer:setTimeout(()=>picker.hidden?open():close(),e.pointerType==='pen'?500:350)};
      }
    }
    endScrub();
  };
  function endScrub(){
    clearTimeout(scrub?.peekTimer);
    scrub=null;
    trigger.classList.remove('held');
  }
  trigger.onlostpointercapture=trigger.onpointercancel=endScrub;
  window.addEventListener('blur',endScrub);
  trigger.onclick=e=>{if(!e.detail && performance.now()-lastPenUp>550){open();buttons.find(b=>!b.hidden)?.focus();}};
  trigger.onkeydown=e=>{
    lastPenUp=-Infinity;
    if(['ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault();stage.setViewAngle(stage.viewRotation()+(e.key==='ArrowUp'?-1:1));
    }
  };
  picker.onpointermove=e=>{
    if(tracking!==null && tracking!==e.pointerId)return;
    probe(e.clientX,e.clientY);
  };
  // Safari may dispatch the compatibility click to the canvas after the
  // picker disappears on pointerup. Consume it before canvas selection runs.
  let dismissClick=false;
  window.addEventListener('pointerdown',e=>{
    dismissClick=false;
    if(!trigger.contains(e.target))cancelPendingTap();
  },true);
  window.addEventListener('click',e=>{
    if(dismissClick && e.detail){dismissClick=false;e.preventDefault();e.stopImmediatePropagation();}
  },true);
  picker.onpointerup=e=>{
    if(tracking!==e.pointerId)return;
    e.preventDefault(); tracking=null; dismissClick=true;
    const id=probe(e.clientX,e.clientY);
    if(id)choose(id);
    else {
      if(target)stage.setViewAngle(sides[side]-target.angle);
      close();
    }
  };
  picker.onpointercancel=close;
  window.addEventListener('keydown',e=>{
    if(firstTap)cancelPendingTap();
    if(picker.hidden)return;
    if(options.hidden && edges.length && ['ArrowRight','ArrowLeft','ArrowDown','ArrowUp'].includes(e.key)){
      e.preventDefault();e.stopImmediatePropagation();
      const forward=e.key==='ArrowRight' || e.key==='ArrowDown';
      const i=target?edges.indexOf(target):(forward?-1:0);
      target=edges[(i+(forward?1:-1)+edges.length)%edges.length];
      highlight.setAttribute('d',target.path);
    } else if(options.hidden && target && e.key==='Enter'){
      e.preventDefault();e.stopImmediatePropagation();stage.setViewAngle(sides[side]-target.angle);close();trigger.focus();
    } else if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();trigger.focus();}
  },true);
  window.addEventListener('resize',close);
  window.addEventListener('blur',close);
  return (anchor,apply)=>open(anchor,apply);
}
