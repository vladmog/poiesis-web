// Each physical operation is issued from a user action. Opening or polling a
// saved job only reads it, including after the browser or Studio restarts.
import {$,api,confirmBox,el} from './api.js';
import {state,subscribe,setState,areaExcluded} from './store.js';
import {wireJogPad} from './machine.js';
import * as sheets from './sheets.js';

const sheet='sheet-tiled';
let session=null;
const inch=value=>Number(value).toFixed(2);
const positionText=([x,y])=>`X ${inch(x)} · Y ${inch(y)} in`;
const active=s=>!!s && session===s && sheets.isOpen(sheet) && state.project?.slug===s.slug;
const markPosition=(s,id)=>s.job.marks[id];
const deviceKey=st=>[st?.connected,st?.position_known,st?.mock,st?.busy,st?.pen_up].join('/');

function machineCorners(origin,travel,angle=0){
  const rad=angle*Math.PI/180,c=Math.cos(rad),s=Math.sin(rad);
  return [[0,0],[travel[0],0],travel,[0,travel[1]]].map(([x,y])=>[origin[0]+c*x-s*y,origin[1]+s*x+c*y]);
}
function displayPose(job,tile){
  if(job.pose)return job.pose;
  const angle=tile.angle||0;
  const first=Object.entries(job.captures||{})[0];
  if(!first)return {x:tile.origin[0],y:tile.origin[1],angle};
  const [id,[u,v]]=first,[x,y]=job.marks[id];
  const a=angle*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
  return {x:x-c*u+s*v,y:y-s*u-c*v,angle};
}
function recoveryPoint(lines,mm){
  let remaining=mm/25.4;
  for(const line of lines){
    for(let i=1;i<line.length;i++){
      const a=line[i-1],b=line[i],length=Math.hypot(b[0]-a[0],b[1]-a[1]);
      if(!length)continue;
      if(remaining<=length)return a.map((v,j)=>v+(b[j]-v)*remaining/length);
      remaining-=length;
    }
  }
  return lines.at(-1)?.at(-1);
}
function configureRecovery(s){
  const byCount=$('tiled-recovery-unit').value==='count';
  const max=byCount?(s.job.uncertain_count??s.job.preview.length):s.job.uncertain_mm;
  $('tiled-length-caption').textContent=byCount?'Completed strokes and dots (of '+max+')':'Completed pen-down distance (mm)';
  for(const id of ['tiled-extent','tiled-length']){
    const input=$(id);input.max=max;input.step=byCount?'1':'any';input.value=0;
  }
}
function reviewChoice(s){
  const byCount=$('tiled-recovery-unit').value==='count',n=Number($('tiled-length').value);
  const query=byCount?{completed_runs:n}:{progress_mm:n};
  return {byCount,n,query,key:[s.job.id,s.job.revision,byCount,n].join('/')};
}
function paintReviewPoint(s,point){
  const dot=$('tiled-review-point');
  if(!dot || !s.map)return;
  dot.style.display=point?'':'none';
  if(point){
    const [x,y]=s.map(point);dot.setAttribute('cx',x);dot.setAttribute('cy',y);
  }
}
async function fetchReviewPoint(s,choice){
  if(s.pointCache?.key===choice.key)return s.pointCache.point;
  if(s.pointRequest?.key===choice.key)return s.pointRequest.promise;
  const query=new URLSearchParams({job_id:s.job.id,revision:s.job.revision,...choice.query});
  const request={key:choice.key};
  request.promise=api(s.url+'/review-point?'+query).then(({point})=>{
    if(active(s) && s.job?.stage==='review' && reviewChoice(s).key===choice.key){
      s.pointCache={key:choice.key,point};paintReviewPoint(s,point);
    }
    return point;
  }).finally(()=>{if(s.pointRequest===request)s.pointRequest=null;});
  s.pointRequest=request;
  return request.promise;
}
function refreshReviewPoint(s){
  clearTimeout(s.pointTimer);
  if(!active(s) || s.job?.stage!=='review')return;
  const field=$('tiled-length');
  if(!field.validity.valid){paintReviewPoint(s,null);return;}
  const choice=reviewChoice(s);
  if(!s.job.review_sampled){
    const lines=s.job.preview||[];
    const point=choice.byCount
      ? (choice.n?lines[choice.n-1]?.at(-1):lines[0]?.[0])
      : recoveryPoint(lines,choice.n);
    paintReviewPoint(s,point);
  }else if(s.pointCache?.key===choice.key)paintReviewPoint(s,s.pointCache.point);
  else{
    paintReviewPoint(s,null);
    s.pointTimer=setTimeout(()=>fetchReviewPoint(s,choice).catch(error=>{
      if(active(s) && s.job?.stage==='review' && reviewChoice(s).key===choice.key)setError(error.message);
    }),120);
  }
}
function mapRoute(job){
  return job.phase!=='survey' && job.route?.length ? job.route : job.tiles.map((_,i)=>i);
}
function drawMap(s){
  const job=s.job,svg=$('tiled-map');
  if(!job || !job.tiles.length)return;
  const route=mapRoute(job);
  const index=route.includes(s.inspect)?s.inspect:route.includes(job.index)?job.index:route.at(-1);
  const browsing=index!==job.index && s.inspect!=null;
  const step=route.indexOf(index);
  $('tiled-prev').disabled=step===0;
  $('tiled-next').disabled=step===route.length-1;
  $('tiled-map-label').textContent=(browsing?'Preview ':'Position ')+(step+1)+' / '+route.length;
  $('tiled-live').hidden=!browsing;
  $('tiled-job').classList.toggle('browsing-position',browsing);
  $('tiled-commands').hidden=browsing && job.stage!=='running';
  const tile=job.tiles[index];
  const nominal=machineCorners(tile.origin,job.travel,tile.angle);
  const pose=browsing?{x:tile.origin[0],y:tile.origin[1],angle:tile.angle||0}:displayPose(job,tile);
  const footprint=machineCorners([pose.x,pose.y],job.travel,pose.angle);
  const points=s.whole?job.tiles.flatMap(t=>machineCorners(t.origin,job.travel,t.angle)):[...nominal,...footprint];
  let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
  for(const [x,y] of points){l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);}
  const scale=Math.min(405/Math.max(.01,r-l),204/Math.max(.01,b-t));
  const map=([x,y])=>[242+(x-(r+l)/2)*scale,127+(y-(b+t)/2)*scale];
  s.map=map;
  const polygon=(q,cls)=>el('polygon',{class:cls,points:q.map(p=>map(p).join(',')).join(' ')});
  const path=(lines,cls)=>el('path',{class:cls,d:(lines||[]).filter(line=>line.length).map(line=>'M'+line.map(p=>map(p).map(n=>+n.toFixed(2)).join(',')).join('L')).join(' ')});
  const nodes=[];
  for(const other of job.tiles)nodes.push(polygon(machineCorners(other.origin,job.travel,other.angle),'tile-position'));
  nodes.push(polygon(footprint,'tile-current'));
  if(job.sheet)nodes.unshift(polygon(job.sheet,'tile-sheet'));
  if(job.overview?.length)nodes.push(path(job.overview,'tile-ink'));
  if(browsing){
    const clip=el('clipPath',{id:'tiled-inspect-footprint'});
    clip.append(polygon(footprint,''));
    const ink=path(job.overview,'tile-preview');ink.setAttribute('clip-path','url(#tiled-inspect-footprint)');
    nodes.push(clip,ink);
  }else nodes.push(path(job.preview,'tile-preview'));
  for(const line of browsing?[]:job.preview||[]){
    if(line.length && line.every(p=>p[0]===line[0][0] && p[1]===line[0][1])){
      const [cx,cy]=map(line[0]);nodes.push(el('circle',{cx,cy,r:2,class:'tile-dot'}));
    }
  }
  // A short rail at the top-left makes both the home corner and the
  // orientation visible even when the actual machine is slightly rotated.
  const [a,edge]=footprint,railEnd=a.map((n,i)=>n+(edge[i]-n)*.28);
  const [x1,y1]=map(a),[x2,y2]=map(railEnd);
  if(!browsing && job.stage==='align' && !job.pose && job.translation>0){
    nodes.push(el('circle',{cx:x1,cy:y1,r:job.translation*scale,class:'tile-tolerance'}));
  }
  nodes.push(el('line',{x1,y1,x2,y2,class:'tile-rail'}));
  nodes.push(el('circle',{cx:x1,cy:y1,r:3,class:'tile-home'}));
  const drawingMarks=job.phase==='survey' && !job.survey_recheck?tile.draw||[]:[];
  const released=job.stage==='ready'?job.released_marks||[]:[];
  const shown=new Set(browsing?(tile.marks||[]):[...drawingMarks,...(job.stage==='align'?job.needed||[]:[]),...released]);
  for(const id of shown){
    const p=markPosition(s,id);
    if(!p)continue;
    const [x,y]=map(p),selected=job.stage==='align' && s.mark===id;
    if(x<4||y<4||x>476||y>261)continue;
    const cls=selected?'tile-mark tile-active':'tile-mark';
    nodes.push(el('path',{class:cls,d:`M${x-4} ${y}h8 M${x} ${y-4}v8`}));
    if(selected)nodes.push(el('circle',{cx:x,cy:y,r:8,class:cls}));
    if((!s.whole && (!job.landmark_mode || shown.size<=10)) || selected) {
      const label=el('text',{x:x+(x>420?-6:6),y:y-6,'text-anchor':x>420?'end':'start'});
      label.textContent=id;nodes.push(label);
    }
    if(!browsing && !s.working && !$('tiled-measure').hidden && job.needed.includes(id)){
      const hit=el('circle',{cx:x,cy:y,r:12,fill:'transparent',cursor:'pointer'});
      hit.addEventListener('click',()=>{s.mark=id;render(s);});
      nodes.push(hit);
    }
  }
  if(!browsing && job.stage==='review')nodes.push(el('circle',{id:'tiled-review-point',r:5,class:'tile-dot'}));
  if(!browsing && !$('tiled-measure').hidden && state.status?.position_known){
    const xy=state.status.position;
    const theta=pose.angle*Math.PI/180,c=Math.cos(theta),sn=Math.sin(theta);
    const [cx,cy]=map([pose.x+c*xy[0]-sn*xy[1],pose.y+sn*xy[0]+c*xy[1]]);
    nodes.push(el('path',{class:'tile-pen',d:`M${cx} ${cy}l-4 -9h8Z`}));
    $('tiled-tip').textContent='Pen · '+positionText(xy);
  }
  svg.replaceChildren(...nodes);
  if(!browsing)refreshReviewPoint(s);
  $('tiled-map-scale').setAttribute('aria-pressed',String(s.whole));
  $('tiled-map-scale').title=s.whole?'Zoom to this position':'Show whole job';
}
function setError(message){
  $('tiled-error').textContent=message;
  $('tiled-error').hidden=!message;
}
function scopeOptions(){
  const select=$('tiled-scope');
  select.replaceChildren(new Option('All included drawings','all'));
  for(const [label,kind,items] of [['Papers & regions','area',state.areas],['Drawings','artwork',state.artworks]]){
    const group=document.createElement('optgroup');group.label=label;
    for(const item of items){
      const parent=kind==='area'?item.id:item.area;
      if(!parent || areaExcluded(parent) || item.enabled===false || (kind==='area' && !item.quad))continue;
      group.append(new Option(item.name,kind+':'+item.id));
    }
    if(group.childElementCount)select.append(group);
  }
}
function command(s,label,fn,{primary=false,danger=false,disabled=false}={}){
  const button=document.createElement('button');button.type='button';button.textContent=label;
  if(primary)button.classList.add('solid');
  if(danger)button.classList.add('danger');
  button.disabled=s.working || disabled;
  button.onclick=async event=>{
    const keyboard=event.detail===0;
    await perform(s,fn);
    if(keyboard && active(s)){
      const controls=$('tiled-commands');
      const same=[...controls.querySelectorAll('button:enabled')].find(node=>node.textContent===label);
      (same || controls.querySelector('.solid:enabled,button:enabled'))?.focus({preventScroll:true});
    }
  };
  $('tiled-commands').append(button);
}
function act(s,action,extra={}){
  return api(s.url+'/action','POST',{job_id:s.job.id,revision:s.job.revision,action,...extra});
}
async function jog(s,dx,dy){
  const job=await act(s,'jog',{dx,dy});
  if(active(s))setState({status:await api('/api/status')});
  return job;
}
function localPoint([x,y],origin,angle=0){
  const a=angle*Math.PI/180,dx=x-origin[0],dy=y-origin[1];
  return [Math.cos(a)*dx+Math.sin(a)*dy,-Math.sin(a)*dx+Math.cos(a)*dy];
}
function anchorInstruction(job,tile){
  if(!job.sheet)return 'Place the homed plotter at the highlighted corner ('+positionText(tile.origin)+'), with its rail along the highlighted edge.';
  const [corner,end]=job.sheet, angle=Math.atan2(end[1]-corner[1],end[0]-corner[0])*180/Math.PI;
  const offset=localPoint(tile.origin,corner,angle);
  const directions=offset.map((v,i)=>inch(Math.abs(v))+' in '+(i===0?(v<0?'left':'right'):(v<0?'above':'below')));
  const aligned=Math.abs(Math.sin(((tile.angle||0)-angle)*Math.PI/180))<1e-5;
  return 'From the sheet’s top-left corner, place the homed plotter origin '+directions.join(' and ')+
    (aligned?', with its rail parallel to the sheet’s top edge.':', with its rail along the highlighted edge.');
}
function moveInstruction(job,tile){
  // The draw pass can skip a now-covered tile, so a direction is advisory.
  const origin=positionText(tile.origin);
  if(job.phase!=='survey' || !job.index)return 'Place the plotter near '+origin+'.';
  const previous=job.tiles[job.index-1], [dx,dy]=localPoint(tile.origin,previous.origin,previous.angle);
  const moves=[];
  if(Math.abs(dx)>.005)moves.push(inch(Math.abs(dx))+' in '+(dx>0?'right':'left'));
  if(Math.abs(dy)>.005)moves.push(inch(Math.abs(dy))+' in '+(dy>0?'down':'up'));
  return moves.length?'Move the plotter roughly '+moves.join(' and ')+', keeping the sheet fixed.':'Keep the sheet fixed.';
}
function instructions(s){
  const j=s.job,tile=j.tiles[j.index] || j.tiles.at(-1);
  if(j.phase==='done')return 'All planned ink is complete.';
  if(j.survey_recheck && j.stage==='complete')return 'Measurements recorded. Continue to check the registration across the sheet.';
  if(j.stage==='review' && !j.uncertain_mm)return 'Inspect the highlighted dots. Count them in drawing order and record how many were completed. Enter zero to retry them all.';
  if(j.stage==='review')return j.phase==='survey'
    ? 'Inspect the marks from the interrupted run. Move the point on the map to the last part you can confirm.'
    : 'Inspect the interrupted stroke batch on the sheet. Move the point to the last ink you can confirm before resuming.';
  if(j.stage==='running')return j.phase==='survey'?'Drawing registration marks. Leave the plotter in place.':'Drawing this section. Leave the plotter in place.';
  if(j.stage==='complete')return j.phase==='survey'?'Marks recorded. Continue to see the next placement.':'Section complete. The next position uses the remaining ink.';
  if(j.stage==='ready')return j.phase==='survey'?'Verify the highlighted mark locations before drawing.':'Review the highlighted remaining strokes before drawing.';
  if(j.phase==='survey' && j.index===0 && !j.pose && !j.landmark_mode && !j.survey_recheck){
    if(j.can_reuse_pose || j.alternative_marks?.length)return 'Return to the original starting placement or register to surviving marks before continuing the first survey.';
    return anchorInstruction(j,tile);
  }
  if(s.mark){
    const pose=displayPose(j,tile);
    const local=localPoint(markPosition(s,s.mark),[pose.x,pose.y],pose.angle);
    const count=Object.keys(j.captures||{}).length;
    const placement=j.landmark_mode?'Capture three distinct landmarks spread across this position ('+count+' captured). ':
      j.survey_recheck?'Recheck the existing marks at this position. ':count?'':moveInstruction(j,tile)+' ';
    return placement+'Jog the raised pen to '+s.mark+' (near '+positionText(local)+' on the plotter), then capture it.';
  }
  return 'Place the plotter in the shaded position and register it to the sheet.';
}
function render(s){
  if(!active(s))return;
  const j=s.job;
  $('tiled-plan').hidden=!!j;
  $('tiled-job').hidden=!j;
  $('tiled-create').disabled=s.working;
  if(!j)return;
  const done=j.phase==='done', align=j.stage==='align', survey=j.phase==='survey';
  const initial=align && survey && j.index===0 && !j.pose && !j.landmark_mode && !j.survey_recheck;
  const needs=j.needed||[], captured=j.captures||{};
  if(!needs.includes(s.mark))s.mark=needs.find(id=>!captured[id]) || needs[0] || '';
  $('tiled-pass').textContent=done?'Plot complete':j.survey_recheck?'1 · Verify marks':survey?'1 · Mark the sheet':'2 · Draw the piece';
  const route=!survey && j.route?.length?j.route:null;
  $('tiled-position').textContent=done?'':`Position ${(route?route.indexOf(j.index):j.index)+1} / ${route?route.length:j.tiles.length}`;
  $('tiled-instruction').textContent=instructions(s);
  const error=j.pose?.max_error,quality=$('tiled-fit');
  quality.hidden=Object.keys(captured).length<3 || !Number.isFinite(error) || !['align','ready'].includes(j.stage);
  if(!quality.hidden)quality.textContent='Largest mark error · '+(error*25.4).toFixed(2)+' mm';
  $('tiled-progress').value=j.progress||0;
  $('tiled-percentage').textContent=Math.floor(100*(j.progress||0))+'%';
  const issue=$('tiled-issue');issue.textContent=j.issue||'';issue.hidden=!j.issue;
  const release=j.released_marks||[],marks=$('tiled-marks-note');
  const draw=j.tiles[j.index]?.draw||[];
  marks.textContent=(j.stage==='ready' && release.length)?'Remove temporary tape at '+release.join(', ')+' before drawing.':
    survey && !j.survey_recheck && j.stage==='ready' && draw.length?'Marks to draw: '+draw.join(', ')+'. For removable marks, center a piece of tape up to 6 mm across on each point.':'';
  marks.hidden=!marks.textContent;
  $('tiled-recovery').hidden=j.stage!=='review';
  if(j.stage==='review'){
    $('tiled-recovery').inert=s.working;
    const key=j.id+':'+j.revision;
    if(s.recoveryKey!==key){
      s.recoveryKey=key;
      $('tiled-recovery-unit').value=j.uncertain_mm?'distance':'count';
      $('tiled-recovery-unit').querySelector('[value=distance]').disabled=!j.uncertain_mm;
      configureRecovery(s);
    }
  }else s.recoveryKey=null;
  const device=state.status,connected=!!device?.connected;
  s.deviceKey=deviceKey(device);
  const readyDevice=connected && device.position_known && (!j.target || (device.mock?'simulator':'plotter')===j.target);
  const measuring=align && !initial && needs.length && readyDevice && !device.busy;
  $('tiled-measure').hidden=!measuring;
  if(measuring){
    const select=$('tiled-mark');
    select.replaceChildren(...needs.map(id=>new Option(id+(captured[id]?' · captured':''),id)));
    select.value=s.mark;
    for(const btn of $('tiled-jog').querySelectorAll('button'))btn.disabled=s.working;
  }
  $('tiled-commands').replaceChildren();
  if(j.stage==='running'){
    command(s,'Stop',()=>act(s,'stop'),{danger:true});
  }else if(j.stage==='review'){
    command(s,'Save confirmed progress',async()=>{
      const field=$('tiled-length');
      if(!field.validity.valid)throw new Error('Choose a confirmed value between zero and '+field.max+'.');
      const choice=reviewChoice(s);
      if(j.review_sampled){
        await fetchReviewPoint(s,choice);
        if(!active(s))return;
      }
      const label=choice.byCount?choice.n+' strokes or dots':choice.n.toFixed(2)+' mm';
      if(!await confirmBox('Confirm the interruption point?','Record '+label+' as complete. The rest of this batch will be available to draw again.'))return j;
      if(active(s))return act(s,'recover',choice.query);
    },{primary:true});
  }else if(!done){
    if(j.stage==='complete')command(s,'Continue',()=>act(s,'next'),{primary:true});
    else if(!connected)command(s,'Connect device…',async()=>{sheets.close();$('btn-connect').click();});
    else if(device.busy){
      $('tiled-instruction').textContent='Wait for the current plot to finish before registering this placement.';
      $('tiled-measure').hidden=true;
    }
    else if(!readyDevice){
      $('tiled-instruction').textContent=j.target && (device.mock?'simulator':'plotter')!==j.target?
        'Reconnect the '+j.target+' used for this job.':'Establish the carriage home position in Machine controls, then reopen this job.';
      command(s,'Machine controls',async()=>{sheets.close();$('machine-more').open=true;$('machine-dock').scrollIntoView({block:'nearest'});});
    }else if(initial && !j.can_reuse_pose && !j.alternative_marks?.length)command(s,'Set starting position',()=>act(s,'anchor'),{primary:true});
    else if(measuring){
      const prediction=j.pose && Object.keys(captured).length>=2?'check':'approach';
      command(s,'Approach '+s.mark,async()=>{
        const job=await act(s,prediction,{mark:s.mark});
        if(active(s))setState({status:await api('/api/status')});
        return job;
      });
      if(!device.pen_up)command(s,'Raise pen',()=>jog(s,0,0),{primary:true});
      else command(s,'Capture '+s.mark,async()=>{
        const job=await act(s,'capture',{mark:s.mark});
        s.mark=(job.needed||[]).find(id=>!job.captures?.[id])||s.mark;
        return job;
      },{primary:true});
    }else if(j.stage==='ready'){
      const verb=device.mock?'Simulate':'Draw';
      command(s,verb+(survey?' marks':' section'),()=>act(s,'run'),{primary:true,disabled:!j.can_run});
    }
    if(align && readyDevice && !device.busy && j.can_reuse_pose)command(s,'Use same placement',async()=>{
      if(!await confirmBox('Use the same placement?','Confirm that the plotter base and sheet stayed in place and the carriage is homed to its original physical origin.'))return j;
      return act(s,'reuse_pose',{assert_unmoved:true});
    });
    if(align && readyDevice && !device.busy && !j.landmark_mode && j.alternative_marks?.length)
      command(s,'Use surviving landmarks',()=>act(s,'use_landmarks'));
    if(!device?.busy && !initial && (j.landmark_mode || j.pose || Object.keys(captured).length) && ['align','ready'].includes(j.stage))
      command(s,'Realign',()=>act(s,'realign'));
  }
  $('tiled-discard').disabled=s.working || j.stage==='running';
  drawMap(s);
}
function poll(s){
  clearTimeout(s.timer);
  if(!active(s) || s.job?.stage!=='running')return;
  s.timer=setTimeout(async()=>{
    if(!active(s) || s.working)return;
    const before=s.job;
    try{
      const job=await api(s.url);
      if(active(s) && s.job===before && !s.working){
        setError('');
        if(job?.revision!==before?.revision || job?.stage!==before?.stage){
          s.job=job;render(s);
        }
      }
    }catch(error){if(active(s))setError(error.message);}
    poll(s);
  },700);
}
async function perform(s,fn){
  if(!active(s)||s.working)return;
  s.working=true;clearTimeout(s.timer);setError('');render(s);
  try{
    const result=await fn();
    if(active(s) && result!==undefined){
      if(result?.stage==='align' && !Object.keys(result.captures||{}).length)s.mark='';
      s.job=result;
    }
  }catch(error){
    if(active(s)){
      setError(error.message);
      try{s.job=await api(s.url);}catch{ /* Preserve the last known status until reconnection. */ }
    }
  }finally{
    if(active(s)){s.working=false;render(s);poll(s);}
  }
}
async function open(){
  const slug=state.project?.slug;
  if(!slug)return;
  const s={slug,url:'/api/projects/'+encodeURIComponent(slug)+'/tiled',job:null,working:false,whole:true,mark:''};
  session=s;
  $('tiled-plan').hidden=true;$('tiled-job').hidden=true;setError('');
  scopeOptions();
  sheets.open(sheet,{onClose:()=>{clearTimeout(s.timer);clearTimeout(s.pointTimer);if(session===s)session=null;}});
  try{
    const job=await api(s.url);
    if(!active(s))return;
    s.job=job;render(s);poll(s);
  }catch(error){if(active(s))setError(error.message);}
}
export function wireTiledPlot(){
  $('tiled-open').onclick=open;
  subscribe(()=>{
    const s=session,st=state.status;
    if(s && sheets.isOpen(sheet) && state.project?.slug!==s.slug){sheets.close();return;}
    if(!active(s)||!s.job||!st)return;
    if(deviceKey(st)!==s.deviceKey)render(s);
    else if(!$('tiled-measure').hidden && s.lastPosition!==st.position?.join(','))drawMap(s);
    s.lastPosition=st.position?.join(',');
  });
  $('tiled-create').onclick=()=>perform(session,async()=>{
    const s=session,translation=$('tiled-translation'),angle=$('tiled-angle');
    if(!translation.reportValidity()||!angle.reportValidity())return;
    const [scope,id]=$('tiled-scope').value.split(':');
    return api(s.url,'POST',{scope,id,tolerance_mm:Number(translation.value),angle_deg:Number(angle.value)});
  });
  $('tiled-discard').onclick=()=>perform(session,async()=>{
    const s=session;
    if(!await confirmBox('Discard this plotting job?','Its saved registration marks and ink progress will be removed.'))return;
    await act(s,'discard');return null;
  });
  $('tiled-map-scale').onclick=()=>{session.whole=!session.whole;drawMap(session);};
  for(const [id,delta] of [['tiled-prev',-1],['tiled-next',1]]){
    $(id).onclick=()=>{
      const s=session, route=mapRoute(s.job);
      const current=route.includes(s.inspect)?s.inspect:route.includes(s.job.index)?s.job.index:route.at(-1);
      const next=route[route.indexOf(current)+delta];
      s.inspect=next===s.job.index?null:next;drawMap(s);
    };
  }
  $('tiled-live').onclick=()=>{session.inspect=null;drawMap(session);};
  $('tiled-canvas').onclick=()=>{sheets.close();$('btn-plot-close').click();};
  $('tiled-mark').onchange=()=>{session.mark=$('tiled-mark').value;render(session);};
  $('tiled-recovery-unit').onchange=()=>{configureRecovery(session);refreshReviewPoint(session);};
  for(const [id,other] of [['tiled-length','tiled-extent'],['tiled-extent','tiled-length']]){
    $(id).oninput=()=>{$(other).value=$(id).value;refreshReviewPoint(session);};
  }
  const pad=$('jog-controls').querySelector('.jog').cloneNode(true);
  for(const node of pad.querySelectorAll('[id]'))node.removeAttribute('id');
  $('tiled-jog').append(pad);
  wireJogPad(pad,(dx,dy)=>{const s=session;return perform(s,()=>jog(s,dx,dy));},()=>{
    const job=session?.job, tile=job?.tiles[job.index];
    if(!tile)return null;
    return $('tiled-map').getScreenCTM()?.rotate(displayPose(job,tile).angle);
  });
}
