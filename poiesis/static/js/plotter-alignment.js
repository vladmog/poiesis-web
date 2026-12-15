// Registration measures the machine against fixed paper. Only the Apply action
// changes the composition; jogging uses the plotter's native axes throughout.
import {$, api, el} from './api.js';
import {applyProjectState,setState,state} from './store.js';

import * as stage from './stage.js';
import {bounds} from './resize-geometry.js';
import {wireJogPad, bumpJogStep} from './machine.js';
import {canvasMap} from './plotter-pose.js';

let draft=null, session=null;
export function pickAlignment(target) {
  if(!session)return false;
  session.pick(target);
  return true;
}
export function positionAlignmentMenu() {
  if(session?.phase!=='mode')return;
  const dialog=session.dialog;
  const anchor=document.querySelector('.plotter-label-bg') || document.querySelector('.plotter-rail');
  const box=(anchor || $('view-options')).getBoundingClientRect();
  const safe=getComputedStyle(document.body);
  const left=parseFloat(safe.paddingLeft)+4, right=innerWidth-parseFloat(safe.paddingRight)-4;
  const top=parseFloat(safe.paddingTop)+4, bottom=innerHeight-parseFloat(safe.paddingBottom)-4;
  dialog.style.left=Math.max(left,Math.min(right-dialog.offsetWidth,box.left+(box.width-dialog.offsetWidth)/2))+'px';
  dialog.style.top=Math.max(top,Math.min(bottom-dialog.offsetHeight,box.top-dialog.offsetHeight-6))+'px';
}
export function drawAlignmentTargets(svg) {
  if(!session)return;
  if(session.slug!==state.project?.slug || state.status?.busy || (session.precision && !state.status?.connected)){session.close();return;}
  const {phase,areas,area}=session;
  if(phase!=='paper' && phase!=='edge')return;
  const group=el('g',{class:'alignment-targets'});
  const target=(value,label)=>({'data-align-pick':value,role:'button',tabindex:0,'aria-label':label});
  for(const sheet of phase==='paper'?areas:[area]){
    const q=sheet.boundary || sheet.quad;
    group.append(el('polygon',{points:q.map(p=>p.join(',')).join(' '),class:'alignment-paper',
      ...(phase==='paper'?target(sheet.id,'Select '+sheet.name):{'pointer-events':'none'})}));
    if(phase==='edge')q.forEach((_,i)=>{
      const edge=sheet.boundary ? String(i) : edges[i];
      const [x1,y1]=q[i],[x2,y2]=q[(i+1)%q.length];
      const line={x1,y1,x2,y2,'vector-effect':'non-scaling-stroke'};
      const g=el('g',{...target(edge,sheet.boundary?'Select edge '+(i+1):'Select '+edge+' edge'),class:'alignment-edge'});
      g.append(el('line',{...line,class:'edge-hit'}),el('line',{...line,class:'edge-visible'}));
      const mx=(x1+x2)/2,my=(y1+y2)/2;
      const grip={x1:mx,y1:my,x2:mx+(x2-x1)*.0001,y2:my+(y2-y1)*.0001,'vector-effect':'non-scaling-stroke'};
      g.append(el('line',{...grip,class:'edge-grip-outline'}),el('line',{...grip,class:'edge-grip'}));
      group.append(g);
    });
  }
  svg.append(group);
}
export function alignmentPreview() {
  return draft?.slug===state.project?.slug ? draft : null;
}
const edges=['top','right','bottom','left'];
const corners=['top left','top right','bottom right','bottom left'];

export async function openAlignment() {
  if (!state.project || state.status?.busy || $('plotter-alignment')) return;
  $('view-options').open=false;
  const slug=state.project.slug, endpoint='/api/projects/'+encodeURIComponent(slug)+'/composition';
  const dialog=document.createElement('dialog');
  dialog.id='plotter-alignment';
  dialog.setAttribute('aria-label','Align plotter');
  dialog.innerHTML=`<fieldset><p class="instruction" aria-live="polite"></p><div class="controls"></div></fieldset>
    <button class="dismiss" aria-label="Close">×</button><p role="alert"></p>`;
  document.querySelector('.canvas-caption').append(dialog);
  const field=dialog.querySelector('fieldset'), controls=dialog.querySelector('.controls');
  const hint=dialog.querySelector('.instruction'),error=dialog.querySelector('[role=alert]');
  let snapshot, area, edge, precise=false, corner=null, pending=false, committing=false;
  const events=new AbortController();
  function close(){
    if(session?.dialog!==dialog || (committing && state.project?.slug===slug))return;
    events.abort();draft=null;session=null;
    document.body.removeAttribute('data-align-phase');
    dialog.remove();stage.render();
  }
  function phase(value){
    session.phase=value;
    document.body.dataset.alignPhase=value;
    dialog.className=value;
    dialog.querySelector('.dismiss').hidden=value==='mode';
    dialog.style.left=dialog.style.top='';
  }
  session={slug,dialog,close,areas:[],pick(target){
    if(session.phase==='mode'){close();return;}
    if(pending)return;
    if(session.phase==='paper' && target?.[0]==='alignment'){
      area=session.areas.find(p=>p.id===target[1]);
      if(area)edgePage();
    }else if(session.phase==='edge' && target?.[0]==='alignment' && (edges.includes(target[1]) || area.boundary && /^\d+$/.test(target[1]))){
      edge=area.boundary ? Number(target[1]) : target[1];
      if(precise)precisionPage();
      else run(()=>save());
    }
  }};
  dialog.querySelector('.dismiss').onclick=close;
  document.addEventListener('keydown',ev=>{
    if(ev.key==='Escape'){ev.preventDefault();close();return;}
    if(session.phase!=='measuring' || pending || ev.metaKey || ev.ctrlKey)return;
    const dir={ArrowLeft:'-1,0',ArrowRight:'1,0',ArrowUp:'0,-1',ArrowDown:'0,1'}[ev.key];
    if(dir){
      ev.preventDefault();
      if(ev.shiftKey)bumpJogStep(1);
      if(ev.altKey)bumpJogStep(-1);
      dialog.querySelector('[data-jog="'+dir+'"]').click();
    }
  },{capture:true,signal:events.signal});
  document.addEventListener('pointerdown',ev=>{
    if(!dialog.contains(ev.target) && !ev.target.closest('#preview-wrap'))close();
  },{capture:true,signal:events.signal});
  async function run(fn) {
    if(pending)return;
    pending=true;field.disabled=true;error.textContent='';
    try {await fn();} catch(e){error.textContent=e.message;}
    finally {field.disabled=false;pending=false;}
  }
  function button(label,fn,parent=controls) {
    const b=document.createElement('button');b.textContent=label;
    b.onclick=()=>run(fn);parent.append(b);return b;
  }
  function modePage(){
    session.precision=false;phase('mode');draft=null;controls.replaceChildren();hint.textContent='';
    for(const [label,precision] of [['Align',false],['Precision align',true]]) {
      const choice=button(label,async()=>{
        const current=await api(endpoint);
        if(!dialog.isConnected || state.project?.slug!==slug)return;
        snapshot=current;
        session.areas=current.areas.filter(a=>a.quad && !a.problem).sort((a,b)=>a.depth-b.depth);
        session.precision=precise=precision;
        if(session.areas.length===1){
          area=session.areas[0];
          edgePage();
        }else paperPage();
        const extent=bounds(session.areas.flatMap(sheet=>sheet.quad));
        if(extent)stage.fitView(extent);
      });
      if(precision)choice.dataset.precisionAlign='';
    }
    if(!dialog.open){
      dialog.show();
      dialog.focus({preventScroll:true});
    }
    stage.render();positionAlignmentMenu();
  }
  function paperPage(){
    phase('paper');draft=null;corner=null;controls.replaceChildren();
    hint.textContent=session.areas.length?'Tap a paper or region':'Define a paper or region first.';
    button('Back',modePage);stage.render();
  }
  function edgePage(){
    phase('edge');session.area=area;draft=null;corner=null;controls.replaceChildren();
    hint.textContent='Tap an edge of '+area.name;
    // If a face fills another target, there is no uncovered surface to tap.
    const outline=area.boundary || area.quad;
    const contains=([x,y])=>outline.every(([ax,ay],i)=>{
      const [bx,by]=outline[(i+1)%outline.length];
      return (bx-ax)*(y-ay)-(by-ay)*(x-ax)>=-1e-8;
    });
    for(const other of session.areas){
      if(other===area || !(other.boundary || other.quad).every(contains))continue;
      // Only underlying targets need an alternative. Visible children can be tapped normally.
      if(session.areas.indexOf(other)>session.areas.indexOf(area))continue;
      button('Use '+other.name,()=>{area=other;edgePage();});
    }
    button('Back',session.areas.length===1?modePage:paperPage);stage.render();
  }
  function previewPosition(current=corner) {
    if(!dialog.isConnected)return;
    const q=area.boundary || area.quad, i=area.boundary ? edge : edges.indexOf(edge);
    const start=q[i], end=q[(i+1)%q.length];
    let angle=Math.atan2(end[1]-start[1],end[0]-start[0]);
    if(corner && current){
      const u=current[0]-corner[0],v=current[1]-corner[1];
      if(u>Math.abs(v) && Math.hypot(u,v)>=.05)angle-=Math.atan2(v,u);
    }
    const [u,v]=corner || [0,0], c=Math.cos(angle), s=Math.sin(angle);
    draft={slug,start,end,pose:{x:start[0]-c*u+s*v,y:start[1]-s*u-c*v,angle:angle*180/Math.PI}};
    stage.render();
  }
  function frameAlignment(){
    const q=area.quad;
    const [w,h]=state.travel, map=canvasMap(draft.pose);
    const [l,t,r,b]=bounds([...q,...[[0,-.4],[w,-.4],[w,h],[0,h]].map(map)]);
    stage.fitView([l-.5,t-.5,r+.5,b+.5]);
  }
  async function save(along=null) {
    const alignment={area:area.id,edge};
    if(along)Object.assign(alignment,{corner,along});
    const manifest={plotter_alignment:alignment,base_revision:snapshot.revision};
    committing=true;
    dialog.querySelector('.dismiss').disabled=true;
    previewPosition(along);
    const pose=draft.pose;
    try {
      await api(endpoint+'/apply','POST',manifest);
    } catch(error) {
      if(session?.dialog===dialog){draft=null;stage.render();}
      throw error;
    } finally {
      committing=false;
      dialog.querySelector('.dismiss').disabled=false;
    }
    if(state.project?.slug!==slug)return;
    // The write succeeded. Keep its pose even if the subsequent refresh fails.
    setState({project:{...state.project,plotter_pose:pose}});
    const doc=await api('/api/project');
    if(state.project?.slug===slug && doc.project.slug===slug)applyProjectState(doc,{external:true});
    close();
  }
  async function position(){
    const st=await api('/api/status');
    if(!st.connected || !st.position_known || st.busy)throw Error('Connect and establish Home in Machine before capturing a point.');
    return st.position;
  }
  function capturePoint(point){
    // A homed device can report -0.000000001 in at its travel boundary.
    return point.map((value,axis)=>{
      const limit=state.travel[axis];
      if(!Number.isFinite(value) || value < -1e-7 || value > limit+1e-7)
        throw Error('The pen is outside plotter travel. Jog inside the work area and capture this point again.');
      return Math.max(0,Math.min(limit,value));
    });
  }
  function precisionPage(){
    phase('measuring');
    const i=area.boundary ? edge : edges.indexOf(edge);previewPosition();controls.replaceChildren();
    hint.textContent=area.boundary
      ? (corner ? 'Jog along edge '+(i+1)+' toward vertex '+((i+1)%area.boundary.length+1)+'. Capture a point on the edge.'
                : 'Jog to vertex '+(i+1)+' of '+area.name+', at the start of the selected edge.')
      : corner ? 'Jog along the '+edge+' edge toward the '+corners[(i+1)%4]+' corner. Capture a point well away from the first.'
      : 'Set the plotter roughly parallel to the '+edge+' edge. Jog the pen to the '+corners[i]+' corner of '+area.name+'.';
    const pad=$('jog-controls').querySelector('.jog').cloneNode(true);
    for(const node of pad.querySelectorAll('[id]'))node.removeAttribute('id');
    controls.append(pad);
    wireJogPad(pad,(dx,dy)=>run(async()=>{
      await position();
      if(!dialog.isConnected)return;
      await api('/api/pen','POST',{action:'up'});
      if(!dialog.isConnected)return;
      const st=await api('/api/jog','POST',{dx,dy});
      previewPosition(st.position);
    }));
    button(corner?'Capture edge & align':'Capture corner',async()=>{
      const p=capturePoint(await position());
      if(!dialog.isConnected)return;
      if(corner)await save(p);
      else {corner=p;precisionPage();}
    });
    button('Show alignment',frameAlignment);
    button('Back',()=>{if(corner){corner=null;precisionPage();}else edgePage();});
  }
  modePage();
}
