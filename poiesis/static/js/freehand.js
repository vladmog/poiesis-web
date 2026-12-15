// Freehand ink stays local until Done. Only newly received samples are painted
// during a stroke; pan, zoom and undo replay the draft in the new camera.
import {assignments} from './stroke-assignments.js';
import {freehandSelection} from './freehand-selection.js';
import {submitSketch,removeSubmittedSketch} from './preview.js';
import {$,api,toast} from './api.js';
import * as stage from './stage.js';
import {inverse,map} from './canvas-tools.js';
import {bounds,corners,smallestContainer} from './resize-geometry.js';
import {state,selectedArtwork,selectionIntent} from './store.js';

const unitSquare=[[0,0],[1,0],[1,1],[0,1]];
const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
const diff=(a,b)=>[a[0]-b[0],a[1]-b[1]];
const distance=(a,b)=>Math.hypot(...diff(a,b));

// Clip to the actual convex face before inverting its bilinear frame.
// Each re-entry gets a new pen-down path.
function clipped(line,outline){
  if(!outline)return [line];
  const sign=Math.sign(outline.reduce((s,p,i)=>s+cross(p,outline[(i+1)%outline.length]),0));
  const paths=[];
  let run=null;
  for(let i=1;i<line.length;i++){
    const a=line[i-1],b=line[i],d=diff(b,a);
    let lo=0,hi=1;
    for(let j=0;j<outline.length;j++){
      const p=outline[j],edge=diff(outline[(j+1)%outline.length],p);
      const start=sign*cross(edge,diff(a,p)),rate=sign*cross(edge,d);
      if(Math.abs(rate)<1e-12){if(start< -1e-10){lo=2;break;}}
      else if(rate>0)lo=Math.max(lo,-start/rate);
      else hi=Math.min(hi,-start/rate);
    }
    if(lo>hi){run=null;continue;}
    const at=t=>[a[0]+d[0]*t,a[1]+d[1]*t];
    if(!run || lo>1e-9){run=[at(lo)];paths.push(run);}
    run.push(at(hi));
    if(hi<1-1e-9)run=null;
  }
  return paths;
}

// Simplify only on save. The maximum deviation is measured in paper inches.
function simplify(points){
  if(points.length<3)return points;
  const keep=new Uint8Array(points.length), stack=[[0,points.length-1]];
  keep[0]=keep[points.length-1]=1;
  while(stack.length){
    const [l,r]=stack.pop(),[x,y]=points[l],dx=points[r][0]-x,dy=points[r][1]-y;
    const len=dx*dx+dy*dy;
    let best=.0015**2,index=l;
    for(let i=l+1;i<r;i++){
      const u=points[i][0]-x,v=points[i][1]-y;
      const t=len?Math.max(0,Math.min(1,(u*dx+v*dy)/len)):0;
      const error=(u-t*dx)**2+(v-t*dy)**2;
      if(error>best){best=error;index=i;}
    }
    if(index!==l){keep[index]=1;stack.push([l,index],[index,r]);}
  }
  return points.filter((_,i)=>keep[i]);
}

function paddedBounds(lines,pad){
  const box=bounds(lines.flat());
  return [box[0]-pad,box[1]-pad,box[2]+pad,box[3]+pad];
}
export function containingArea(strokes,areas){
  return smallestContainer(strokes.flat(),areas);
}
function strokeGroups(draft){
  const {strokes,area,anywhere,key,review,previous=[]}=draft;
  const groups=review?[...review.groups()].map(([id,lines])=>({
    area:review.area(id),strokes:lines
  })):[{area:anywhere?containingArea(strokes,state.areas):area,strokes}];
  const unused=new Set(previous);
  const reserved=groups.map(group=>previous.find(p=>p.owner===(group.area?.id ?? null)));
  let serial=0;
  return groups.map((group,i)=>{
    const member=reserved[i] || [...unused].find(p=>!reserved.includes(p));
    unused.delete(member);
    let nextKey=key;
    if(!member && (review || previous.length)){
      do{nextKey=key+'-part-'+serial++;}while(previous.some(p=>p.key===nextKey));
    }
    return {...group,key:member?.key || nextKey,member};
  });
}
export function sketchManifest(strokes,area,key,root=false,{preserveGeometry=false}={}){
  const lines=strokes.flatMap(points=>{
    // A single Pencil contact is a physical dot, represented by a tiny mark.
    const line=points.length===1?[points[0],[points[0][0]+.001,points[0][1]]]:points;
    const parts=clipped(line,area?.boundary || area?.quad);
    return preserveGeometry?parts:parts.map(simplify);
  });
  if(!lines.length)throw Error('Draw inside the selected paper or region before saving.');
  const quad=area?.quad || (root?unitSquare:corners(paddedBounds(lines,.02)));
  const uv=lines.map(line=>line.map(p=>{
    const v=inverse(quad,p);
    if(!v)throw Error('This region has no usable drawing frame.');
    return v;
  }));
  const [l,t,r,b]=paddedBounds(uv,.0001);
  const path=uv.map(line=>'M'+line.map(([x,y])=>
    (1000*(x-l)/(r-l)).toFixed(5)+' '+(1000*(y-t)/(b-t)).toFixed(5)).join(' L')).join(' ');
  return {areas:area || root?[]:[{key:key+'-region',kind:'region',name:'Sketch region',quad}],
    elements:[{key,name:'Freehand',...(root?{root_placed:true}:{parent:area?.id || key+'-region'}),
      source:{type:'svg',svg:'<svg xmlns="http://www.w3.org/2000/svg" width="1in" height="1in" viewBox="0 0 1000 1000"><path fill="none" stroke="black" d="'+path+'"/></svg>'},
      crop:unitSquare,placement:{fit_mode:'stretch',margin:{value:0,unit:'in'},canvas_frame:corners([l,t,r,b])}}]};
}

// Keep existing source points exact while a draft is open. Only new or
// transformed strokes need the inverse mapping and simplifying.
function editedSketch(draft){
  const {edit,strokes}=draft;
  const boundary=edit.expand?(draft.area.root?null:draft.area.boundary || draft.area.quad):edit.frame;
  const lines=strokes.flatMap(line=>{
    if(edit.original.has(line))return [edit.original.get(line)];
    const points=line.length===1?[line[0],[line[0][0]+.001,line[0][1]]]:simplify(line);
    return clipped(points,boundary).map(run=>run.map(p=>{
      const uv=inverse(edit.frame,p);
      if(!uv)throw Error('This drawing frame cannot map that stroke.');
      return uv;
    }));
  });
  if(!lines.length)throw Error('Draw inside the frame before saving.');
  const element={key:edit.key,existing_id:edit.id};
  let box=[0,0,1,1];
  if(edit.expand){
    const [l,t,r,b]=bounds(lines.flat());
    box=[Math.min(0,l),Math.min(0,t),Math.max(1,r),Math.max(1,b)];
    if(box.some((v,i)=>v!==[0,0,1,1][i])){
      element.placement={canvas_frame:corners(box).map(uv=>inverse(draft.area.quad,map(edit.frame,...uv)))};
    }
  }
  const [l,t,r,b]=box;
  const path=lines.map(line=>'M'+line.map(([x,y])=>
    (1000*(x-l)/(r-l)).toFixed(6)+' '+(1000*(y-t)/(b-t)).toFixed(6)).join(' L')).join(' ');
  element.source={type:'svg',svg:'<svg xmlns="http://www.w3.org/2000/svg" width="1in" height="1in" viewBox="0 0 1000 1000"><path fill="none" stroke="black" d="'+path+'"/></svg>'};
  return {elements:[element]};
}

export function wireFreehand(hooks){
  const dialog=$('freehand-editor'),canvas=dialog.querySelector('canvas'),ctx=canvas.getContext('2d');
  const select=$('freehand-parent'),done=$('freehand-done'),undo=$('freehand-undo'),cancel=$('freehand-cancel');
  const message=$('freehand-message'),footer=document.querySelector('.canvas-caption');
  let draft=null,pen=null,raf=0,layout=null,observer=null;
  const pendingPaint=new Set();
  const fingers=new Map();
  let navigating=false;
  const history=[];
  const selection=freehandSelection(dialog,{
    lines:()=>draft.strokes,
    reviewing:()=>!!draft?.review,
    selectionChanged:n=>{$('assignment-reassign').disabled=!n;},
    repaint:redraw,
    busy:()=>!draft || draft.saving || !!pen || selection.active,
    screen:([x,y])=>{
      const m=layout.matrix;
      return [m.a*x+m.c*y+(m.e-layout.left),m.b*x+m.d*y+(m.f-layout.top)];
    },
    world:([x,y])=>{
      const p=new DOMPoint(x+layout.left,y+layout.top).matrixTransform(layout.inverse);
      return [p.x,p.y];
    },
    replace:lines=>{
      history.push(draft.strokes);draft.strokes=lines;redraw();controls();
    }
  });
  const local=e=>[e.clientX-layout.left,e.clientY-layout.top];
  $('tab-freehand').addEventListener('click',()=>{
    const valid=state.areas.filter(a=>a.quad);
    select.replaceChildren(...valid.map(a=>new Option(a.name,a.id)));
    if(!valid.length)select.add(new Option('New sketch region',''));
    if(valid.some(a=>a.id===hooks.target()))select.value=hooks.target();
  });
  function controls(){
    $('freehand-split').hidden=!draft?.anywhere || !!draft.review;
    $('freehand-split').disabled=!draft?.strokes.length;
    done.disabled=(!draft?.graphLayer && !draft?.strokes.length) || draft.saving;
    undo.disabled=!history.length || draft.saving;
    cancel.disabled=!!draft?.saving;
  }
  function paint(line,start){
    if(!line?.length || start>=line.length)return;
    ctx.beginPath();
    ctx.moveTo(...line[Math.max(0,start-1)]);
    if(line.length===1)ctx.lineTo(line[0][0]+.0001,line[0][1]);
    for(let i=Math.max(1,start);i<line.length;i++)ctx.lineTo(...line[i]);
    ctx.lineWidth=layout.width;const review=draft.review,id=review?.owners.get(line);
    ctx.strokeStyle=review?review.color(id):layout.ink;
    ctx.globalAlpha=review?review.opacity(id):1;ctx.stroke();ctx.globalAlpha=1;
  }
  function flush(){
    raf=0;
    if(!layout)return;
    for(const stroke of pendingPaint){
      paint(stroke.line,stroke.painted);
      stroke.painted=stroke.line.length;
    }
    pendingPaint.clear();
  }
  function redraw(){
    if(!draft)return;
    cancelAnimationFrame(raf);raf=0;
    const svg=stage.stageSvg(),m=svg?.querySelector('.stage-scene')?.getScreenCTM();
    if(!m)return;
    const rect=svg.getBoundingClientRect(),dpr=window.devicePixelRatio || 1;
    const bar=footer.getBoundingClientRect();
    const height=bar.height && bar.top>rect.top?Math.min(rect.bottom,bar.top)-rect.top:rect.height;
    if(!rect.width || !height)return;
    Object.assign(dialog.style,{left:rect.left+'px',top:rect.top+'px',width:rect.width+'px',height:height+'px'});
    canvas.width=Math.ceil(rect.width*dpr);canvas.height=Math.ceil(height*dpr);
    ctx.setTransform(m.a*dpr,m.b*dpr,m.c*dpr,m.d*dpr,(m.e-rect.left)*dpr,(m.f-rect.top)*dpr);
    ctx.lineCap=ctx.lineJoin='round';
    if(draft.anywhere){ctx.shadowColor='white';ctx.shadowBlur=dpr;}
    layout={left:rect.left,top:rect.top,matrix:m,inverse:m.inverse(),width:Math.max(.009,1.4/Math.hypot(m.a,m.b)),ink:draft.area || draft.anywhere?'#141414':getComputedStyle(dialog).color};
    const outline=draft.area?.root?null:draft.edit && !draft.edit.expand?draft.edit.frame:(draft.area?.boundary || draft.area?.quad);
    if(outline){
      ctx.beginPath();outline.forEach((p,i)=>i?ctx.lineTo(...p):ctx.moveTo(...p));ctx.closePath();
      ctx.lineWidth=stage.scale();ctx.strokeStyle=getComputedStyle(dialog).color;ctx.stroke();ctx.clip();
    }
    if(draft.review){
      for(const id of draft.review.groups().keys()){
        const area=draft.review.area(id);
        const shape=area?.boundary || area?.quad;
        if(!shape)continue;
        ctx.beginPath();shape.forEach((p,i)=>i?ctx.lineTo(...p):ctx.moveTo(...p));ctx.closePath();
        ctx.strokeStyle=draft.review.color(id);ctx.lineWidth=stage.scale()*2;
        ctx.globalAlpha=draft.review.opacity(id);ctx.stroke();ctx.globalAlpha=1;
      }
    }
    if(draft.graphLayer){
      ctx.lineWidth=layout.width;ctx.strokeStyle=getComputedStyle(dialog).color;ctx.globalAlpha=.45;
      for(const line of draft.graphLayer.reference){
        ctx.beginPath();line.forEach((p,i)=>i?ctx.lineTo(...p):ctx.moveTo(...p));ctx.stroke();
      }
      ctx.globalAlpha=1;
    }
    for(const line of draft.strokes)if(!selection.hideInk(line))paint(line,0);
    pendingPaint.clear();
    if(pen){paint(pen.line,0);pen.painted=pen.line.length;}
    if(!selection.active)selection.render();
  }
  function warnOnLeaving(e){e.preventDefault();e.returnValue='';}
  function end(){
    window.removeEventListener('beforeunload',warnOnLeaving);
    cancelAnimationFrame(raf);raf=0;observer?.disconnect();fingers.clear();navigating=false;pendingPaint.clear();
    document.getElementById('freehand-muted-original')?.remove();
    dialog.classList.remove('source-sketch','assignment-review');
    $('assignment-tools').hidden=$('assignment-destinations').hidden=true;
    const layer=draft?.graphLayer;
    selection.reset();history.length=0;draft=pen=layout=null;dialog.close();layer?.closed();
  }
  function muteOriginal(edit){
    if(!edit || document.getElementById('freehand-muted-original'))return;
    const style=document.createElement('style');style.id='freehand-muted-original';
    style.textContent='#preview .ink[data-artwork="'+CSS.escape(edit.id)+'"]{visibility:hidden}';
    document.head.append(style);
  }
  function muteMembers(){
    if(!draft.previous?.length)return;
    muteOriginal(draft.previous[0]);
    document.getElementById('freehand-muted-original').textContent=draft.previous.map(p=>
      '#preview .ink[data-artwork="'+CSS.escape(p.id)+'"]').join(',')+'{visibility:hidden}';
  }
  function resume(){
    if(!draft)return false;
    if(draft.saving)toast('Saving your sketch…');
    else if(draft.slug!==state.project.slug)toast('Reopen '+draft.slug+' to recover your unsaved sketch.',true);
    else{hooks.start();muteOriginal(draft.edit);muteMembers();dialog.showModal();redraw();controls();observer.observe(stage.stageSvg());observer.observe(footer);}
    return true;
  }
  function open(area,edit=null,anywhere=false,ready=null){
    if(resume())return;
    if(!ready?.graphLayer)hooks.start();stage.cancelGesture();
    draft={slug:state.project.slug,key:'sketch-'+Array.from(crypto.getRandomValues(new Uint32Array(3)),n=>n.toString(16)).join('-'),
      anywhere,ready,area:area?structuredClone(area):null,strokes:edit?[...edit.original.keys()]:[],saving:false,edit};

    if(ready?.graphLayer){
      draft.graphLayer=ready.graphLayer;draft.ready=null;
      draft.strokes=structuredClone(ready.graphLayer.lines);
    }
    message.textContent=draft.graphLayer?'Draw on result':area?'Draw on '+area.name:anywhere?'Draw on canvas':'Draw to create a sketch region';
    if(edit){
      message.textContent=edit.expand?'Edit '+edit.name:'Edit source strokes · '+edit.name;
      muteOriginal(edit);
      dialog.classList.toggle('source-sketch',!edit.expand);
    }
    dialog.showModal();redraw();controls();
    observer=new ResizeObserver(redraw);observer.observe(stage.stageSvg());observer.observe(footer);
  };
  document.addEventListener('poiesis:draw-graph-layer',event=>{
    if(draft){toast('Finish the open sketch first.');event.detail.closed();return;}
    open(null,null,false,{graphLayer:event.detail});
  });
  function startReview(initial){
    if(!draft.strokes.length)return;
    draft.review=assignments(draft.strokes,state.areas,initial,()=>{
      selection.clear();draft.review.render();redraw();
    });
    dialog.classList.add('assignment-review');
    $('assignment-tools').hidden=$('assignment-destinations').hidden=false;
    selection.setTool('lasso');draft.review.render();controls();draft.review.fit();redraw();
  }
  $('freehand-split').onclick=()=>startReview();
  $('assignment-auto').onclick=()=>{selection.clear();draft.review.automatic();draft.review.render();redraw();};
  $('assignment-reassign').onclick=()=>draft.review.choose(selection.selected);
  $('assignment-merge').onclick=()=>{
    draft.review=null;dialog.classList.remove('assignment-review');
    $('assignment-tools').hidden=$('assignment-destinations').hidden=true;
    selection.setTool('draw');message.textContent='Keep as one drawing';controls();redraw();
  };
  const quick=$('canvas-sketch');
  quick.hidden=false;
  quick.onclick=()=>{if(document.body.dataset.workspace!=='plot')open(null,null,true);};
  $('freehand-start').onclick=()=>{
    const target=hooks.target();
    if(target?.ready)open({name:target.name,quad:target.quad},null,false,target.ready);
    else open(state.areas.find(a=>a.id===select.value));
  };
  function sample(e){
    const samples=e.getCoalescedEvents?.() || [];
    for(const s of samples.length?[...samples,e]:[e]){
      const pt=new DOMPoint(s.clientX,s.clientY).matrixTransform(layout.inverse);
      const p=[pt.x,pt.y],last=pen.line.at(-1);
      if(!last || distance(last,p)>.0001)pen.line.push(p);
    }
    pendingPaint.add(pen);
    if(!raf)raf=requestAnimationFrame(flush);
  }
  function fingerPose(){
    const [a,b]=fingers.values();
    return b?[(a[0]+b[0])/2,(a[1]+b[1])/2,distance(a,b)]:[...a,0];
  }
  canvas.onpointerdown=e=>{
    if(!draft || draft.saving || !layout || e.button!==0)return;
    const touch=e.pointerType==='touch';
    if(touch && ((pen && !fingers.has(pen.id)) || (selection.active && !fingers.size)))return; // Palm during Pencil input.
    if(!touch && !fingers.size && (pen || selection.active))return;
    e.preventDefault();canvas.setPointerCapture(e.pointerId);
    if(touch){
      fingers.set(e.pointerId,[e.clientX,e.clientY]);
      if(fingers.size>=2 || navigating){
        if(!navigating){
          const first=fingers.keys().next().value;
          if(selection.active)selection.up({pointerId:first,type:'pointercancel'},local(e));
          pen=null;redraw();
        }
        navigating=true;return;
      }
      if(selection.active)return;
    }else if(fingers.size){
      if(selection.active)selection.up({pointerId:fingers.keys().next().value,type:'pointercancel'},local(e));
      pen=null;fingers.clear();navigating=false;redraw();
    }
    if(draft.review?.pick(stage.toUnits(e.clientX,e.clientY),e))return;
    if(selection.down(e.pointerId,local(e)))return;
    pen={id:e.pointerId,line:[],painted:0};sample(e);
  };
  canvas.onpointermove=e=>{
    if(!navigating && fingers.has(e.pointerId))fingers.set(e.pointerId,[e.clientX,e.clientY]);
    if(selection.active && selection.move(e.pointerId,local(e)))return;
    if(pen?.id===e.pointerId){sample(e);return;}
    if(!navigating || !fingers.has(e.pointerId) || fingers.size!==2)return;
    const [x,y,d]=fingerPose();fingers.set(e.pointerId,[e.clientX,e.clientY]);
    const [u,v,h]=fingerPose();
    if(d>1 && h>1)stage.zoomAt(x,y,h/d);
    stage.panByPixels(u-x,v-y);redraw();
  };
  function release(e){
    fingers.delete(e.pointerId);
    if(!fingers.size)navigating=false;
    if(selection.active && selection.up(e,local(e)))return;
    if(pen?.id!==e.pointerId)return;
    if(e.type==='pointerup'){
      // Preserve the tail even if the next stroke starts before the next frame.
      sample(e);draft.strokes.push(pen.line);history.push(null);
      pen=null;
      if(draft.strokes.length===1)controls();
      return;
    }
    pen=null;redraw();controls();
  }
  canvas.onpointerup=canvas.onpointercancel=release;
  canvas.onlostpointercapture=e=>{
    if(!canvas.hasPointerCapture(e.pointerId))release(e);
  };
  // Navigation uses pointer events. Suppress redundant native tap gestures on the ink surface.
  for(const type of ['touchstart','touchend']){
    canvas.addEventListener(type,e=>{if(e.cancelable)e.preventDefault();},{passive:false});
  }
  undo.onclick=()=>{
    if(!draft || draft.saving || pen || selection.active || !history.length)return;
    const previous=history.pop();
    if(previous)draft.strokes=previous;
    else draft.strokes.pop();
    selection.clear();redraw();controls();
  };
  cancel.onclick=end;
  dialog.oncancel=e=>{e.preventDefault();if(!draft.saving)end();};
  dialog.onkeydown=e=>{
    e.stopPropagation();
    if((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==='z'){e.preventDefault();undo.click();}
  };
  done.onclick=async()=>{
    if(!draft || pen || selection.active || done.disabled)return;
    if(draft.graphLayer){
      draft.graphLayer.save(draft.strokes.map(line=>line.length>2?simplify(line):line));
      end();return;
    }
    if(draft.edit && !history.length){end();return;}
    draft.saving=true;controls();
    window.addEventListener('beforeunload',warnOnLeaving);
    const intent=selectionIntent();
    const submitted=[];
    let finishSubmission;
    const saving=new Promise(resolve=>{finishSubmission=resolve;});
    try{
      const {slug}=draft;
      if(draft.ready)draft.area.id=await draft.ready;
      const groups=strokeGroups(draft);
      const unchanged=group=>group.member && group.member.owner===(group.area?.id ?? null) &&
        group.strokes.length===group.member.lines.length && group.strokes.every((line,i)=>line===group.member.lines[i]);
      if(draft.previous?.length===groups.length && groups.every(unchanged)){
        end();return;
      }
      const url='/api/projects/'+encodeURIComponent(slug)+'/composition';
      const manifest={areas:[],elements:[]};
      for(const {strokes,area,key,member} of groups.filter(group=>!unchanged(group))){
        const part=draft.edit?editedSketch(draft):sketchManifest(strokes,area,key,draft.anywhere && !area);
        if(member){
          const element=part.elements[0];
          element.existing_id=member.id;
          delete element.name;
          if(!area)element.parent=null;
        }
        manifest.areas.push(...(part.areas || []));
        manifest.elements.push(...part.elements);
        if(draft.edit && !draft.edit.expand)continue;
        const outline=area?.root?null:area?.boundary || area?.quad;
        const ink=strokes.flatMap(line=>clipped(line.length===1?[line[0],[line[0][0]+.001,line[0][1]]]:line,outline));
        const parent=area?.quad || part.areas?.[0]?.quad || unitSquare;
        const uv=part.elements[0].placement?.canvas_frame;
        const frame=uv?uv.map(p=>map(parent,...p)):draft.edit.frame;
        const entry=submitSketch(slug,member?.id || draft.edit?.id,ink,frame,area);
        entry.saving=saving;
        submitted.push(entry);
      }
      const removed=(draft.previous || []).filter(p=>!groups.some(g=>g.member===p));
      if(removed.length)manifest.contents={action:'delete',targets:removed.map(p=>p.id)};
      observer.disconnect();
      document.getElementById('freehand-muted-original')?.remove();
      dialog.close();
      const snapshot=await api(url);
      if(!snapshot.active)throw Error('Reopen this project before saving your sketch.');
      if((draft.edit || draft.previous) && snapshot.revision!==(draft.edit?.revision || draft.revision))throw Error('The project changed. Cancel and reopen the drawing before saving.');
      for(const {area} of groups){
        if(!area || area.root)continue;
        const current=snapshot.areas.find(a=>a.id===area.id);
        if(JSON.stringify([current?.quad,current?.boundary])!==JSON.stringify([area.quad,area.boundary]))throw Error('The target moved while you were drawing. Restore its position before saving.');
      }
      message.textContent='Saving sketch…';
      const result=await api(url+'/apply','POST',{...manifest,base_revision:snapshot.revision});
      const ids=manifest.elements.map(element=>draft.edit?.id || result.refs[element.key].id);
      submitted.forEach((entry,i)=>{entry.id=ids[i];});
      end();
      try{
        const version=await hooks.saved(ids[0] || groups[0].member?.id,slug,intent);
        for(const entry of submitted){
          if(version)entry.version=version;
          else removeSubmittedSketch(entry);
        }
      }catch(error){
        submitted.forEach(removeSubmittedSketch);toast('Sketch saved. '+error.message,true);
      }
    }catch(error){
      submitted.forEach(removeSubmittedSketch);
      message.textContent=error.message;draft.saving=false;
      if(!dialog.open && state.project?.slug===draft.slug)resume();
      else if(!dialog.open)toast('Sketch save failed. Reopen '+draft.slug+' to recover it.',true);
      controls();
    }finally{finishSubmission?.();}
  };
  return async (art,review=false)=>{
    if(!art || resume())return;
    const slug=state.project.slug,url='/api/projects/'+encodeURIComponent(slug)+'/composition';
    const [snapshot,source]=await Promise.all([api(url),api(url+'/geometry/'+encodeURIComponent(art.id)+'?member='+encodeURIComponent(art.members[0].id))]);
    if(slug!==state.project?.slug || selectedArtwork()?.id!==art.id || draft)return;
    if(snapshot.revision!==source.revision)throw Error('The project changed while opening the sketch. Try again.');
    const target=snapshot.artworks.find(a=>a.id===art.id);
    if(!target || !source.loaded)throw Error('The saved strokes are unavailable.');
    const area=snapshot.areas.find(a=>a.id===target.area) || (target.root_placed?{quad:unitSquare,root:true}:null);
    const frame=area?.quad && (target.canvas_frame || unitSquare).map(uv=>map(area.quad,...uv));
    const key=Object.keys(snapshot.refs).find(k=>snapshot.refs[k].id===art.id && snapshot.refs[k].kind!=='area') || 'edit-'+art.id;
    const fullCrop=target.crop && ['tl','tr','br','bl'].every((k,i)=>unitSquare[i].every((v,j)=>target.crop[k]?.[j]===v));
    const expand=!!(frame && target.fit_mode==='stretch' && !target.rotate_deg && !target.margin && fullCrop && !target.members[0].cropped);
    // A custom placement or crop is edited in its unmodified source space.
    const sourceFrame=frame || corners([0,0,1,1]);
    const original=new Map(source.polylines.map(line=>[line.map(p=>map(sourceFrame,...p)),line]));
    if(review){
      const base=key.replace(/-part-\d+$/,'');
      const related=Object.entries(snapshot.refs).filter(([k,r])=>r.kind==='artwork' &&
        (k===base || (k.startsWith(base+'-part-') && /^\d+$/.test(k.slice(base.length+6)))));
      if(!related.length)related.push([key,{id:art.id}]);
      const members=await Promise.all(related.map(async ([k,ref])=>{
        const a=snapshot.artworks.find(item=>item.id===ref.id);
        const owner=snapshot.areas.find(item=>item.id===a?.area);
        if(!a || a.members.length!==1 || a.members[0].cropped || a.rotate_deg || a.margin ||
           a.fit_mode!=='stretch' || !['tl','tr','br','bl'].every((c,i)=>unitSquare[i].every((v,j)=>a.crop?.[c]?.[j]===v)))
          throw Error('Restore the Freehand source crop and stretch placement before editing assignments.');
        const geometry=a.id===art.id?source:await api(url+'/geometry/'+encodeURIComponent(a.id)+'?member='+encodeURIComponent(a.members[0].id));
        if(!geometry.loaded || geometry.revision!==snapshot.revision)throw Error('The sketch changed. Reopen assignments.');
        const parent=owner?.quad || unitSquare;
        const frame=(a.canvas_frame || unitSquare).map(p=>map(parent,...p));
        return {key:k,id:a.id,owner:owner?.id ?? null,lines:geometry.polylines.map(line=>line.map(p=>map(frame,...p)))};
      }));
      if(draft || slug!==state.project?.slug || selectedArtwork()?.id!==art.id)return;
      open(null,null,true);
      draft.key=base;draft.previous=members;draft.revision=snapshot.revision;
      draft.strokes=members.flatMap(m=>m.lines);
      muteMembers();startReview(members.flatMap(m=>m.lines.map(line=>[line,m.owner])));
      return;
    }
    open(area,{id:art.id,name:target.name,key,revision:snapshot.revision,original,frame:sourceFrame,expand});
  };
}
