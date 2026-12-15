// Effects belong to one drawing or area. Geometry comes from the same plan used for plotting.
import { $, api, el, text, toast } from './api.js';
import { plotLocks, state, selectedArea, selectedArtwork, setState } from './store.js';
import * as stage from './stage.js';
import { inverse, map } from './canvas-tools.js';
import { isActive as simulating } from './simulation.js';
import { pane, restoreCanvasSplit } from './studio.js';
import { updateSvgChildren } from './svg-update.js';

const titles = {grid:'Grid shuffle', warp:'Warp', perlin:'Perlin noise', crop:'Crop', fluted_glass:'Fluted glass'};
const identity = (rows, cols) => Array.from({length:rows * cols}, (_, index) => index);
const pending = new Map();
let changed, ownerKey, expanded, arranging, selectedCell, press, lastRender;
let coveredGridOpener = null;
const defaults = {
  grid: () => ({rows:3, cols:3, order:identity(3,3)}),
  warp: () => ({axis:'y', amount:.1, waves:1}),
  fluted_glass: () => ({subdivisions_x:12, subdivisions_y:8, gap_mm:12, ior:1.52}),
  perlin: () => ({scale_mm:15, amplitude_x_mm:2, amplitude_y_mm:2, seed:0}),
  crop: () => ({left:.1, top:.1, right:.9, bottom:.9}),
};

function owner() {
  if (!state.project || (state.status?.busy ? plotLocks() : simulating()) || document.body.dataset.workspace !== 'compose') return null;
  const art = state.focus === 'art';
  const item = art ? selectedArtwork() : state.focus === 'area' && selectedArea();
  if (!item) return null;
  const kind = art ? 'artwork' : 'area';
  return {item, kind, list:art ? 'artworks' : 'areas', slug:state.project.slug,
    key:JSON.stringify([state.project.slug,kind,item.id])};
}

function updateFrom(data, target) {
  if (state.project?.slug !== target.slug || data?.project?.slug !== target.slug) return;
  const version = data.document_version, current = state.documentVersion;
  // A delayed stack write may arrive after a newer full composition snapshot.
  if (version && current && (version.session !== current.session || version.revision < current.revision)) return;
  const row = data[target.list].find(item => item.id === target.item.id);
  if (row) setState({[target.list]:state[target.list].map(item =>
    item.id === row.id ? {...item,effects:row.effects} : item)});
}

export async function flush() {
  let valid=true;
  for (const input of $('effect-stack').querySelectorAll('input[type=number]')) {
    if (!input.commitDraft()) valid=false;
  }
  while (pending.size) {
    if (!(await Promise.all([...pending.values()].map(write=>write.done))).every(Boolean)) return false;
  }
  return valid;
}

function stackFor(target) {
  return pending.get(target.key)?.desired ?? target.item.effects ?? [];
}

function save(target, next) {
  let write = pending.get(target.key);
  if (write) {
    write.desired = next;
  } else {
    write = {desired:next};
    pending.set(target.key,write);
    write.done = writeStack(target,write);
  }
  render();
  return write.done;
}

async function writeStack(target, write) {
  let previous = target.item.effects || [];
  try {
    // Keep just the latest edit queued behind the in-flight write. The server
    // compares each replacement with the exact stack it previously accepted.
    for (;;) {
      const next = write.desired;
      const data = await api('/api/effects/' + target.kind + '/' + encodeURIComponent(target.item.id), 'PUT',
        {project:target.slug,previous,effects:next});
      previous = data[target.list].find(row=>row.id===target.item.id).effects;
      updateFrom(data,target);
      if (next === write.desired) break;
    }
    if (state.project?.slug === target.slug) changed().catch(error => toast(error.message,true));
    return true;
  } catch (error) {
    toast(error.message,true);
    try { updateFrom(await api('/api/project'),target); } catch { /* keep last confirmed state */ }
    return false;
  } finally {
    pending.delete(target.key);
    render();
    if (arranging) renderGrid();
  }
}

function action(label, title, fn) {
  const button = text('button',null,label);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label',title);
  button.onclick = fn;
  return button;
}

function replace(id, patch, target=owner()) {
  if (!target) return;
  return save(target,stackFor(target).map(effect => {
    if (effect.id!==id) return effect;
    const next={...effect,...patch};
    if ('subdivisions_x' in patch || 'subdivisions_y' in patch) delete next.pitch_mm;
    return next;
  }));
}

function field(group, name, control) {
  const label = text('label','effect-field');
  label.append(text('span',null,name),control);
  group.append(label);
  return label;
}

function number(group, bound, effect, prop, label, min, max, step=1, factor=1) {
  const input = text('input'), hint=text('small','effect-field-error');
  Object.assign(input,{type:'number',min,max,step,required:true});
  input.setAttribute('aria-label',label);
  hint.id='effect-error-'+effect.id+'-'+prop;
  input.setAttribute('aria-describedby',hint.id);
  field(group,label,input).append(hint);
  const subdivision=prop==='subdivisions_x' || prop==='subdivisions_y';
  const integral=subdivision || effect.type==='grid' || prop==='seed';
  // Old documents retain their exact millimeter pitch until a count is edited.
  function displayed(row,target) {
    if (!subdivision || !row?.pitch_mm) return row;
    const q=frame(target) || target.item.frame_quad;
    const edge=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
    const inches=q?(edge(q[0],q[1])+edge(q[3],q[2]))/2:target.item.extent_in?.[0];
    const columns=inches?Math.max(1,Math.min(100,Math.round(25.4*inches/row.pitch_mm))):12;
    return {...row,subdivisions_x:columns,subdivisions_y:1};
  }
  let dirty=false, baseline=displayed(effect,bound)[prop], conflict=false;
  const targetForField=() => {
    if (bound.slug!==state.project?.slug) return null;
    const item=state[bound.list].find(row=>row.id===bound.item.id);
    return item && {...bound,item};
  };
  const current=target=>target && stackFor(target).find(row=>row.id===effect.id);
  // Native arrows use the advertised increment. A hand-entered continuous
  // value may fall between those increments and is still a valid parameter.
  function allowFraction() {
    if (integral) return;
    input.step=step;
    if (input.validity.stepMismatch) input.step='any';
  }
  function message(value) {
    hint.textContent=value;
    hint.hidden=!value;
    if (value) input.setAttribute('aria-invalid','true');
    else input.removeAttribute('aria-invalid');
  }
  input.syncEffect = (latest,target=bound) => {
    if (dirty) return;
    baseline=displayed(latest,target)[prop];
    if (input.valueAsNumber/factor!==baseline) {
      input.value=Number((baseline*factor).toPrecision(15));
    }
    allowFraction();
  };
  input.oninput = () => {
    if (conflict) { baseline=displayed(current(targetForField()),targetForField())?.[prop]; conflict=false; }
    dirty=true;
    allowFraction();
    message('');
  };
  input.commitDraft = () => {
    if (!dirty) return true;
    const target=targetForField(), live=displayed(current(target),target);
    if (!live) return true;
    let error='';
    allowFraction();
    if (!input.validity.valid) {
      error=integral
        ? 'Enter a whole number from '+min+' to '+max+'.'
        : 'Enter a number from '+min+' to '+max+'.';
    }
    const value = input.valueAsNumber / factor;
    const candidate={...live,[prop]:value};
    if (!error && live.type==='crop') {
      if (candidate.left>=candidate.right) error='Left must be less than Right.';
      if (candidate.top>=candidate.bottom) error='Top must be less than Bottom.';
    }
    if (!error && live[prop]!==baseline && live[prop]!==value) {
      conflict=true; error='This value changed elsewhere. Edit again to apply.';
    }
    message(error);
    if (error) return false;
    dirty=false;
    if (value!==live[prop]) {
      const patch=subdivision ? {subdivisions_x:candidate.subdivisions_x,subdivisions_y:candidate.subdivisions_y} : {[prop]:value};
      if (live.type==='grid') patch.order=identity(candidate.rows,candidate.cols);
      replace(effect.id,patch,target);
    }
    return true;
  };
  input.onchange=input.onblur=input.commitDraft;
  input.onpointerdown=()=>{ input.step=step; };
  input.onpointerup=input.onpointercancel=allowFraction;
  input.onkeydown=e=>{
    if (e.isComposing) return;
    if (e.key==='ArrowUp' || e.key==='ArrowDown') input.step=step;
    if (e.key==='Enter') { e.preventDefault(); input.commitDraft(); }
    if (e.key==='Escape' && dirty) {
      e.stopPropagation(); e.preventDefault(); dirty=conflict=false;
      message(''); const live=current(targetForField()); if (live) input.syncEffect(live);
    }
  };
  message('');
  input.syncEffect(effect);
}

function shuffle(order) {
  const result = [...order];
  for (let i=result.length-1; i>0; i--) {
    const j = Math.floor(Math.random() * (i+1));
    [result[i],result[j]] = [result[j],result[i]];
  }
  if (result.length > 1 && result.every((v,i) => v === order[i])) [result[0],result[1]] = [result[1],result[0]];
  return result;
}

function frame(target) {
  return target?.kind === 'area' ? target.item.quad
    : state.plan?.pieces.find(piece => piece.artwork === target?.item.id)?.effect_quad;
}

function fields(effect,target) {
  const box = text('div','effect-fields');
  if (effect.type === 'grid') {
    number(box,target,effect,'rows','Rows',1,100);
    number(box,target,effect,'cols','Columns',1,100);
    const arrange = action('Arrange on canvas','Arrange cells on canvas',() => {
      if (arranging === effect.id) return finishArranging();
      document.dispatchEvent(new Event('poiesis:edit-grid'));
      stage.cancelGesture();
      arranging=effect.id;
      selectedCell=null;
      document.body.dataset.effectGrid='true';
      restoreCanvasSplit();
      render(); renderGrid();
      const grid=stage.stageSvg()?.querySelector('.effect-grid')?.getBoundingClientRect();
      const panel=$('inspector').getBoundingClientRect();
      if (grid && grid.left<panel.right && grid.right>panel.left && grid.top<panel.bottom && grid.bottom>panel.top) {
        // Keep the camera in place and expose the cells covered by the inspector.
        coveredGridOpener=arrange;
        pane('canvas');
        stage.refreshScale();
        $('effect-grid-done').focus({preventScroll:true});
      }
    });
    arrange.syncEffect = (latest,owner) => {
      const editing=arranging===effect.id;
      arrange.textContent=editing ? 'Done arranging' : 'Arrange on canvas';
      arrange.title=editing ? 'Finish arranging cells' : 'Arrange cells on canvas';
      arrange.setAttribute('aria-label',arrange.title);
      arrange.disabled=!frame(owner) || !latest.enabled || stage.stageName()!=='machine';
    };
    const randomize = action('Shuffle','Shuffle cells',() => {
      const live=stackFor(owner()).find(row=>row.id===effect.id);
      replace(effect.id,{order:shuffle(live.order)});
    });
    randomize.syncEffect = latest => { randomize.disabled=latest.order.length<2; };
    box.append(randomize,arrange);
  } else if (effect.type === 'fluted_glass') {
    number(box,target,effect,'subdivisions_x','X subdivisions (columns)',1,100);
    number(box,target,effect,'subdivisions_y','Y subdivisions (rows)',1,100);
    box.append(text('small',null,'Use 1 on either axis for strips.'));
    number(box,target,effect,'gap_mm','Glass to artwork (mm)',0,100,.5);
    number(box,target,effect,'ior','Refractive index',1,1.8,.01);
    if (target.kind==='artwork' && target.item.kind==='photo') {
      const preview=action('Preview source photo','Preview source photo through glass',async()=>{
        const current=owner(), quad=frame(current) ?? current?.item.frame_quad;
        const latest=current && stackFor(current).find(row=>row.id===effect.id);
        if (!quad || !latest) return;
        try {
          const {previewGlassPhoto}=await import('./glass-photo-preview.js');
          await previewGlassPhoto(current,quad,latest);
        } catch(error) {toast(error.message,true);}
      });
      box.append(preview);
    }
  } else if (effect.type === 'perlin') {
    number(box,target,effect,'scale_mm','Spatial scale (mm)',.1,10000,.1);
    number(box,target,effect,'amplitude_x_mm','X amplitude (mm)',0,1000,.1);
    number(box,target,effect,'amplitude_y_mm','Y amplitude (mm)',0,1000,.1);
    number(box,target,effect,'seed','Seed',0,65535);
  } else if (effect.type === 'warp') {
    const axis = text('select');
    for (const [value,label] of [['y','Vertical'],['x','Horizontal']]) axis.add(new Option(label,value));
    axis.syncEffect=latest=>{ axis.value=latest.axis; };
    axis.onchange=() => replace(effect.id,{axis:axis.value});
    field(box,'Direction',axis);
    number(box,target,effect,'amount','Amount (%)',-100,100,1,100);
    number(box,target,effect,'waves','Waves',.25,8,.25);
  } else if (effect.type === 'crop') {
    for (const key of ['left','top','right','bottom']) {
      number(box,target,effect,key,key[0].toUpperCase()+key.slice(1)+' (%)',0,100,.1,100);
    }
  }
  return box;
}

function effectRow(effect) {
  const row=text('li','effect-row'), head=text('div','effect-head');
  row.dataset.effectId=effect.id;
  row.dataset.effectType=effect.type;
  const reveal=action('', 'Edit '+titles[effect.type], () => {
    expanded=expanded===effect.id ? null : effect.id;
    render();
  });
  const enabled=text('input');
  enabled.type='checkbox';
  enabled.syncEffect=latest=>{ enabled.checked=latest.enabled; };
  enabled.title='Enable '+titles[effect.type];
  enabled.setAttribute('aria-label',enabled.title);
  enabled.onchange=() => replace(effect.id,{enabled:enabled.checked});
  head.append(enabled,reveal);
  function move(delta,glyph,title) {
    const button=action(glyph,title+' · '+titles[effect.type],() => {
      const target=owner(), next=[...stackFor(target)];
      const index=next.findIndex(item=>item.id===effect.id), dest=index+delta;
      if (index<0 || dest<0 || dest>=next.length) return;
      [next[index],next[dest]]=[next[dest],next[index]];
      save(target,next);
    });
    head.append(button);
    return button;
  }
  const earlier=move(-1,'↑','Move earlier'), later=move(1,'↓','Move later');
  head.append(action('×','Remove '+titles[effect.type],() => {
    const target=owner();
    save(target,stackFor(target).filter(item=>item.id!==effect.id));
  }));
  row.append(head);
  row.layout = (latest,index,count,target) => {
    const open=expanded===effect.id, editor=row.querySelector('.effect-fields');
    reveal.textContent=(index+1)+'. '+titles[effect.type];
    reveal.setAttribute('aria-expanded',String(open));
    earlier.disabled=index===0;
    later.disabled=index===count-1;
    if (open && !editor) row.append(fields(latest,target));
    else if (editor) editor.hidden=!open;
  };
  return row;
}

export function render() {
  const target=owner(), panel=$('effects-panel');
  if (target) {
    const hostId = target.kind === 'artwork' ? 'drawing-effects-host'
      : target.item.kind === 'paper' ? 'paper-effects-host' : 'area-effects-host';
    const host = $(hostId);
    if (panel.parentElement!==host) host.append(panel);
  }
  if (ownerKey!==target?.key) {
    ownerKey=target?.key; expanded=null; lastRender=null; panel.open=false; endGrid();
    const fields=[...$('effect-stack').querySelectorAll('input[type=number]')];
    $('effect-stack').replaceChildren();
    if (fields.map(input=>input.commitDraft()).includes(false)) {
      toast('Invalid effect value discarded. The saved value is still in use.',true);
    }
  }
  panel.hidden=!target;
  if (!target) {lastRender=null; return;}
  const stack=stackFor(target);
  if (arranging && (!stack.some(e=>e.id===arranging && e.enabled) || !frame(target) || stage.stageName()!=='machine')) endGrid();
  const signature=JSON.stringify([target.key,stack.map(effect=>[effect.id,effect.type]),expanded]);
  const list=$('effect-stack');
  if (signature!==lastRender) {
    lastRender=signature;
    const existing=new Map([...list.children].map(row=>[row.dataset.effectId,row]));
    for (const [id,row] of existing) {
      if (!stack.some(effect=>effect.id===id && effect.type===row.dataset.effectType)) {
        existing.delete(id); row.remove();
      }
    }
    stack.forEach((effect,index)=>{
      const row=existing.get(effect.id) || effectRow(effect);
      const before=list.children[index] || null;
      if (row!==before) {
        // WebKit can blur a number input even when moving its existing row.
        // Move its siblings out of the way and keep the active row attached.
        if (row.contains(document.activeElement)) {
          while (list.children[index]!==row) list.append(list.children[index]);
        }
        else list.insertBefore(row,before);
      }
      row.layout(effect,index,stack.length,target);
    });
  }
  $('effect-total').textContent=stack.length || '';
  $('effect-add').disabled=pending.has(target.key) || stack.length>=32;
  // Synchronize values in place: removing a native number field interrupts
  // both keyboard editing and the browser's press-and-hold spinner.
  for (let i=0; i<stack.length; i++) {
    for (const control of list.children[i].querySelectorAll('input,select,button')) {
      control.syncEffect?.(stack[i],target);
    }
  }
}

function endGrid() {
  arranging=null; selectedCell=null; press=null; coveredGridOpener=null;
  delete document.body.dataset.effectGrid;
  $('effect-grid-done').hidden=true;
  stage.stageSvg()?.querySelector('.effect-grid')?.remove();
}

function finishArranging() {
  const opener=coveredGridOpener;
  endGrid();
  if (opener?.isConnected && owner() && document.body.dataset.pane==='canvas') {
    pane('place');
    stage.refreshScale();
    opener.focus({preventScroll:true});
  }
  render();
}

function gridState() {
  const target=owner();
  const effect=arranging && target && stackFor(target).find(e=>e.id===arranging && e.enabled);
  const quad=effect && frame(target);
  return quad && {target,effect,quad};
}

function activateCell(from,to) {
  const grid=gridState();
  if (!grid || Math.max(from, to) >= grid.effect.order.length) return;
  if (from===to) {
    if (selectedCell===null || selectedCell===to) {
      selectedCell=selectedCell===to ? null : to; renderGrid(); return;
    }
    from=selectedCell;
  }
  const order=[...grid.effect.order];
  [order[from],order[to]]=[order[to],order[from]];
  selectedCell=null;
  replace(grid.effect.id,{order});
}

function cellName(effect,index) {
  return 'Cell '+(effect.order[index]+1)+', row '+(Math.floor(index/effect.cols)+1)+', column '+(index%effect.cols+1);
}

function drawCell(grid,index,scale,interactive) {
  const {effect:{cols,rows,order},quad}=grid, x=index%cols, y=Math.floor(index/cols);
  const corners=[[x,y],[x+1,y],[x+1,y+1],[x,y+1]].map(([a,b])=>map(quad,a/cols,b/rows));
  const center=map(quad,(x+.5)/cols,(y+.5)/rows);
  const width=Math.hypot(corners[1][0]-corners[0][0],corners[1][1]-corners[0][1]);
  const height=Math.hypot(corners[3][0]-corners[0][0],corners[3][1]-corners[0][1]);
  const size=Math.min(scale*14,height*.48,width/(String(order[index]+1).length*.7+1));
  const cell=el('g',interactive ? {'data-effect-cell':index,role:'button',tabindex:0,
    'aria-label':cellName(grid.effect,index)} : {'pointer-events':'none'});
  cell.setAttribute('aria-pressed',String(index===selectedCell));
  cell.toggleAttribute('data-drag-source',press?.index===index);
  cell.toggleAttribute('data-drop-target',press?.over===index && press.index!==index);
  const label=el('text',{x:center[0],y:center[1],'font-size':size,'text-anchor':'middle',
    'dominant-baseline':'central','stroke-width':size*.22});
  label.textContent=order[index]+1;
  cell.append(el('polygon',{points:corners.join(' '),'vector-effect':'non-scaling-stroke'}),label);
  return cell;
}

let denseCursor=0;
function updateGridMarkers(layer,grid,index) {
  const surface=layer?.querySelector('[data-grid-surface]');
  if (!surface || !grid) return;
  const {effect}=grid;
  denseCursor=Math.min(index,effect.order.length-1);
  surface.dataset.effectCell=denseCursor;
  surface.setAttribute('aria-label',cellName(effect,denseCursor));
  surface.setAttribute('aria-pressed',String(selectedCell===denseCursor));
  const markers=new Set([selectedCell,press?.index,press?.over,denseCursor]);
  const group=layer.querySelector('.grid-markers');
  const next=document.createDocumentFragment();
  const scale=stage.scale();
  for (const i of markers) {
    if (i==null || i>=effect.order.length) continue;
    const marker=drawCell(grid,i,scale,false);
    if (i===denseCursor) marker.setAttribute('data-grid-cursor','');
    next.append(marker);
  }
  updateSvgChildren(group,next);
}

// Once labels are legible, only visit rows and columns intersecting the view.
function denseLabels(grid,scale) {
  const {quad,effect:{cols,rows,order}}=grid;
  const labels=el('g',{'pointer-events':'none','aria-hidden':'true','text-anchor':'middle',
    'dominant-baseline':'central','font-size':14*scale,'stroke-width':2*scale});
  const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  if (Math.min(distance(quad[0],quad[1]),distance(quad[2],quad[3]))/cols < 10*scale*(1+String(order.length).length) ||
      Math.min(distance(quad[0],quad[3]),distance(quad[1],quad[2]))/rows < 24*scale) return labels;
  const {left,right,top,bottom}=stage.stageSvg().getBoundingClientRect();
  const view=[[left,top],[right,top],[right,bottom],[left,bottom]].map(p=>stage.toUnits(...p));
  const low=[0,1].map(axis=>Math.min(...view.map(p=>p[axis])));
  const high=[0,1].map(axis=>Math.max(...view.map(p=>p[axis])));
  function strips(count,axis) {
    return Array.from({length:count},(_,i)=>i).filter(i=>{
      const points=[i/count,(i+1)/count].flatMap(t=>[0,1].map(s=>axis===0?map(quad,t,s):map(quad,s,t)));
      return [0,1].every(k=>Math.min(...points.map(p=>p[k]))<=high[k] && Math.max(...points.map(p=>p[k]))>=low[k]);
    });
  }
  const xs=strips(cols,0),ys=strips(rows,1);
  const stride=Math.max(1,Math.ceil(Math.sqrt(xs.length*ys.length/400)));
  for (const y of ys) for (const x of xs) {
    if (x%stride || y%stride) continue;
    const [px,py]=map(quad,(x+.5)/cols,(y+.5)/rows);
    const label=el('text',{x:px,y:py});
    label.textContent=order[y*cols+x]+1;
    labels.append(label);
  }
  return labels;
}

function drawDenseGrid(layer,grid,scale) {
  const {quad,effect:{cols,rows}}=grid;
  const surface=el('polygon',{points:quad.join(' '),'data-grid-surface':'',role:'button',tabindex:0,
    'aria-keyshortcuts':'ArrowLeft ArrowRight ArrowUp ArrowDown Enter Space','vector-effect':'non-scaling-stroke'});
  const dividers=[];
  for (let x=1;x<cols;x++) dividers.push('M'+map(quad,x/cols,0)+'L'+map(quad,x/cols,1));
  for (let y=1;y<rows;y++) dividers.push('M'+map(quad,0,y/rows)+'L'+map(quad,1,y/rows));
  layer.append(surface,el('path',{d:dividers.join(''),'pointer-events':'none',fill:'none',
    stroke:'#303030','stroke-width':1,'vector-effect':'non-scaling-stroke'}),
    denseLabels(grid,scale),el('g',{class:'grid-markers','pointer-events':'none','aria-hidden':'true'}));
  updateGridMarkers(layer,grid,denseCursor);
}

export function renderGrid() {
  const svg=stage.stageSvg(), scene=svg?.querySelector('.stage-scene');
  if (!scene) return;
  const old=scene.querySelector('.effect-grid');
  const grid=gridState();
  if (!grid || stage.stageName()!=='machine') { old?.remove(); return; }
  const {quad,effect}=grid, scale=stage.scale();
  if (selectedCell>=effect.order.length) selectedCell=null;
  const signature=JSON.stringify([quad,selectedCell,scale,svg.getAttribute('viewBox'),stage.viewRotation()]);
  if (old?.gridEffect===effect && old.dataset.signature===signature) return;
  const layer=old || el('g',{class:'effect-grid',role:'group','aria-label':'Arrange grid cells'});
  const next=document.createDocumentFragment();
  if (effect.order.length>256) drawDenseGrid(next,grid,scale);
  else for (let index=0;index<effect.order.length;index++) next.append(drawCell(grid,index,scale,true));
  const focused=document.activeElement?.dataset.effectCell;
  updateSvgChildren(layer,next);
  layer.dataset.signature=signature;
  layer.gridEffect=effect;
  if (!old) scene.append(layer);
  if (focused!==undefined && !layer.contains(document.activeElement))
    layer.querySelector('[data-effect-cell="'+focused+'"]')?.focus({preventScroll:true});
  $('effect-grid-done').hidden=false;
}

export function wire(onChanged) {
  changed=onChanged;
  $('effect-add').onchange=async event => {
    const type=event.target.value,target=owner();
    event.target.value='';
    if (!target || !defaults[type]) return;
    const id='fx-'+crypto.getRandomValues(new Uint32Array(2)).join('-');
    expanded=id;
    await save(target,[...stackFor(target),{id,type,enabled:true,...defaults[type]()}]);
  };
  const close=() => { endGrid(); render(); };
  $('effect-grid-done').onclick=finishArranging;
  document.addEventListener('poiesis:photo-frame',close);
  $('effects-panel').addEventListener('toggle',() => { if (!$('effects-panel').open && arranging) close(); });
  const preview=$('preview');
  const consume=e=>{e.preventDefault();e.stopImmediatePropagation();};
  const indexAt=(node,event)=>{
    const cell=node?.closest?.('[data-effect-cell]');
    if (!cell) return null;
    if (!cell.hasAttribute('data-grid-surface') || !event) return Number(cell.dataset.effectCell);
    const grid=gridState();
    if (!grid) return null;
    const uv=inverse(grid.quad,stage.toUnits(event.clientX,event.clientY));
    if (!uv || uv.some(v=>v < -1e-8 || v > 1+1e-8)) return null;
    const {rows,cols}=grid.effect;
    const coord=(value,count)=>Math.min(count-1,Math.max(0,Math.floor(value*count)));
    return coord(uv[1],rows)*cols+coord(uv[0],cols);
  };
  const mark=(node,index)=>{
    const layer=node?.closest?.('.effect-grid');
    if (layer?.querySelector('[data-grid-surface]')) updateGridMarkers(layer,gridState(),index);
  };
  preview.addEventListener('pointerdown',e=>{
    if (!arranging || e.button!==0) return;
    if (press?.type==='touch' && e.pointerType==='touch' && e.pointerId!==press.id) {
      consume(e);
      const first=press; press=null;
      preview.querySelector('[data-drag-source]')?.removeAttribute('data-drag-source');
      preview.querySelector('[data-drop-target]')?.removeAttribute('data-drop-target');
      stage.startPinch(new Map([[first.id,{x:first.x,y:first.y}],[e.pointerId,{x:e.clientX,y:e.clientY}]]));
      return;
    }
    const index=indexAt(e.target,e);
    if (index===null || press || !e.isPrimary) return;
    consume(e);
    press={id:e.pointerId,type:e.pointerType,x:e.clientX,y:e.clientY,index,over:index};
    e.target.closest('[data-effect-cell]').setAttribute('data-drag-source','');
    mark(e.target,index);
    preview.setPointerCapture(e.pointerId);
  },true);
  preview.addEventListener('pointermove',e=>{
    if (!arranging) return;
    if (!press) {
      if (e.pointerType==='mouse' && e.target.hasAttribute?.('data-grid-surface')) {
        const index=indexAt(e.target,e);
        if (index!==null && index!==denseCursor) mark(e.target,index);
      }
      return;
    }
    if (press.id!==e.pointerId) return;
    consume(e);
    press.x=e.clientX; press.y=e.clientY;
    const under=document.elementFromPoint(e.clientX,e.clientY);
    const over=indexAt(under,e);
    if (over===press.over) return;
    preview.querySelector('[data-drop-target]')?.removeAttribute('data-drop-target');
    press.over=over;
    const layer=preview.querySelector('.effect-grid');
    if (layer?.querySelector('[data-grid-surface]')) updateGridMarkers(layer,gridState(),over??press.index);
    else if (over!==null && over!==press.index) preview.querySelector('[data-effect-cell="'+over+'"]')?.setAttribute('data-drop-target','');
  },true);
  for (const event of ['pointerup','pointercancel','lostpointercapture']) preview.addEventListener(event,e=>{
    if (press?.id!==e.pointerId) return;
    const {index}=press; press=null;
    preview.querySelector('[data-drag-source]')?.removeAttribute('data-drag-source');
    preview.querySelector('[data-drop-target]')?.removeAttribute('data-drop-target');
    consume(e);
    if (preview.hasPointerCapture(e.pointerId)) preview.releasePointerCapture(e.pointerId);
    const dest=indexAt(document.elementFromPoint(e.clientX,e.clientY),e);
    if (event==='pointerup' && dest!==null) activateCell(index,dest);
  },true);
  preview.addEventListener('click',e=>{ if (arranging && (indexAt(e.target)!==null || e.target===preview)) consume(e); },true);
  window.addEventListener('keydown',e=>{
    if (!arranging) return;
    if (e.key==='Escape') { consume(e); finishArranging(); return; }
    const index=indexAt(e.target);
    if (index===null) return;
    if (e.key===' ' || e.key==='Enter') {
      consume(e); activateCell(index,index);
      preview.querySelector('[data-effect-cell="'+index+'"]')?.focus({preventScroll:true});
    } else if (e.target.hasAttribute('data-grid-surface') && e.key.startsWith('Arrow')) {
      consume(e);
      const {rows,cols}=gridState().effect;
      const x=index%cols,y=Math.floor(index/cols);
      const dx=Number(e.key==='ArrowRight')-Number(e.key==='ArrowLeft');
      const dy=Number(e.key==='ArrowDown')-Number(e.key==='ArrowUp');
      mark(e.target,Math.min(rows-1,Math.max(0,y+dy))*cols+Math.min(cols-1,Math.max(0,x+dx)));
    } else if (['Delete','Backspace'].includes(e.key)) consume(e);
  },true);
}
