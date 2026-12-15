// Shared Contents selection and actions; dragging is one way to choose a parent.
import { $, api, confirmBox, guard, promptBox, text, toast } from './api.js';
import { submittedSketches, previewDrawingDelete, plotLocks, applyProjectState, areaById, selectedArtwork, state } from './store.js';
import {queueParameterEdit} from './parameter-data.js';
import {saveCollection} from './layout-save.js';
import * as generators from './generators.js';

const selectedAreas = new Set(), selectedGroups = new Set(), listeners = new Set();
let project = null, hooks = {}, saving = false, gesture = null, suppressClick = false;
let dialog = null, ghost = null, marqueeSelected = false;
const busy = () => saving || !!state.status?.busy;
const blocked = value => saving || entries(value).some(item=>plotLocks(item.kind,item.id));
const entries = value => [
  ...(value.groups || []).map(id => ({kind:'parameter',id})),
  ...(value.areas || []).map(id => ({kind:'area',id})),
  ...(value.artworks || []).map(id => ({kind:'art',id})),
];
const selectionSet = kind => kind==='parameter' ? selectedGroups : kind==='area' ? selectedAreas : state.picked;
const record = item => item.kind==='parameter' ? state.project?.variables?.groups?.find(g=>g.id===item.id) : item.kind === 'area' ? areaById(item.id) : state.artworks.find(a=>a.id===item.id);
const parent = item => item.kind === 'area' ? record(item)?.parent : record(item)?.area;
const key = item => `${item.kind}:${item.id}`;
const notify = (finishSelection=false) => listeners.forEach(fn=>fn(getSelection(),finishSelection));

export function syncSelection() {
  if (project !== state.project?.slug) { project=state.project?.slug; clearSelection({silent:true}); dialog?.close(); }
  for (const id of selectedGroups) if (!record({kind:'parameter',id})) selectedGroups.delete(id);
  for (const id of selectedAreas) if (!areaById(id)) selectedAreas.delete(id);
  for (const id of state.picked) if (!state.artworks.some(a=>a.id===id)) state.picked.delete(id);
}
export const getSelection = () => ({areas:[...selectedAreas],artworks:[...state.picked],groups:[...selectedGroups]});
export const subscribeSelection = fn => { listeners.add(fn); return ()=>listeners.delete(fn); };
export function setSelection(kind,id,additive=false) {
  marqueeSelected=false;
  if (!additive) clearSelection({silent:true});
  selectionSet(kind).add(id); notify(kind==='parameter' && !additive);
}
export function selectGroup(areas, artworks, additive, {marquee=false,groups=[]}={}) {
  if(!additive)clearSelection({silent:true});
  marqueeSelected=marquee;
  for(const id of groups)selectedGroups.add(id);
  for(const id of areas)selectedAreas.add(id);
  for(const id of artworks)state.picked.add(id);
  notify();
}
export function toggleSelection(kind,id,additive=true,{marquee=false}={}) {
  marqueeSelected=marquee;
  const selected=selectionSet(kind), had=selected.has(id);
  if (!additive) clearSelection({silent:true});
  if(had)selected.delete(id);else selected.add(id);notify();
}
export function clearSelection({silent=false,finishSelection=false}={}) { marqueeSelected=false;selectedAreas.clear();selectedGroups.clear();state.picked.clear();if(!silent)notify(finishSelection); }

function within(id,ancestor) {
  const visited=new Set();
  for(let a=areaById(id);a&&!visited.has(a.id);a=areaById(a.parent)) {
    if(a.id===ancestor)return true;visited.add(a.id);
  }
  return false;
}
export function normaliseSelection(value=getSelection()) {
  const all=entries(value).filter(record), areas=all.filter(a=>a.kind==='area');
  const roots=all.filter(item=>!areas.some(a=>key(a)!==key(item)&&within(parent(item),a.id)));
  return {groups:[...new Set(roots.filter(a=>a.kind==='parameter').map(a=>a.id))],areas:[...new Set(roots.filter(a=>a.kind==='area').map(a=>a.id))],artworks:[...new Set(roots.filter(a=>a.kind==='art').map(a=>a.id))]};
}
const affectsDraft = value => {
  const art=selectedArtwork();
  return art && (value.artworks.includes(art.id)||value.areas.some(id=>within(art.area,id)));
};
function valid(value,target) {
  if(value.groups?.length || !areaById(target))return false;
  const items=entries(normaliseSelection(value));
  return items.length>0 && items.every(item=>item.kind!=='area'||!within(target,item.id))
    && items.some(item=>parent(item)!==target);
}
// Publish the committed document and its visible ink in the same render.
function contentsPreview(data, deleting) {
  const plan=state.plan, before=plan?.documentVersion, after=data.document_version;
  if (!plan || (!deleting && !data.artwork_copies)) return null;
  if (!deleting && (!before || !after || before.session!==after.session ||
      before.project!==after.project || before.revision+1!==after.revision ||
      plan.scope?.scope!=='all' || state.status?.busy || document.body.dataset.workspace!=='compose')) return null;
  const copies=new Map(Object.entries(data.artwork_copies || {}).map(([source,id])=>[id,source]));
  const sourcePieces=new Map(), machinePaths=new Map();
  let offset=0;
  for (const piece of plan.pieces) {
    sourcePieces.set(piece.artwork,piece);
    machinePaths.set(piece.artwork,plan.polylines.slice(offset,offset+piece.plot_path_count));
    offset+=piece.plot_path_count;
  }
  const pieces=[], polylines=[];
  for (const art of data.artworks) {
    const source=copies.get(art.id) || art.id, piece=sourcePieces.get(source);
    if (!piece || (!art.area && !art.root_placed)) continue;
    const movedToParent=deleting && piece.area!==art.area;
    const quad=movedToParent ? data.areas.find(area=>area.id===art.area)?.quad : piece.quad;
    pieces.push(source===art.id && !movedToParent ? piece :
      {...piece,artwork:art.id,name:art.name,area:art.area,area_name:art.area_name,quad});
    for (const line of machinePaths.get(source)) polylines.push(line);
  }
  return {...plan,pieces,polylines,documentVersion:deleting?null:after,estimate:null,parked:deleting?plan.parked:null};
}
async function update(path,value,fields={},selectCopiesAsGroup=false) {
  const slug=state.project?.slug;
  saving=true;hooks.onRender?.();
  try {
    const data=await api(path,'POST',{...value,...fields});
    if(state.project?.slug!==slug)return null;
    const deleting=path==='/api/contents/delete' || path==='/api/contents/delete-keep-contents';
    const groupsOnly=deleting && value.groups?.length && !value.areas.length && !value.artworks.length;
    const preview=groupsOnly?null:contentsPreview(data,deleting);
    if (state.documentVersion?.session===data.document_version?.session &&
        state.documentVersion?.revision>data.document_version?.revision) return null;
    if (!applyProjectState(data,{preview:preview?{plan:preview}:undefined})) return null;
    if (preview) {
      $('stat-time').textContent='…';
    }
    if(data.copied){
      const copies=entries(data.copied);
      // A paper and its selected descendants produce just one movable root.
      // Select it before replanning so its label can be dragged immediately.
      if(copies.length===1 && (!selectCopiesAsGroup || copies[0].kind==='area')){
        hooks.onCopy?.(copies[0].id,copies[0].kind);
      }else{
        selectGroup(data.copied.areas,data.copied.artworks,false,{marquee:marqueeSelected});
      }
    }
    const refresh=hooks.onChanged?.();
    if (preview || groupsOnly) Promise.resolve(refresh).catch(error=>toast(error.message,true));
    else await refresh;
    return data;
  }finally{saving=false;hooks.onRender?.();}
}
export function hasVisibleRoot(value) {
  return entries(normaliseSelection(value)).some(item=>record(item).enabled);
}
export function toggleVisibility(value) {
  if(blocked(value)||value.groups?.length)return;
  return guard(()=>update('/api/contents/visibility',value,{enabled:!hasVisibleRoot(value)}));
}
export function duplicateSelection(value=getSelection(),{asGroup=document.body.dataset.selecting==='true'}={}) {
  const items=entries(value);
  if(blocked(value)||!items.length||value.groups?.length)return;
  return guard(async()=>{
    const data=await update('/api/contents/duplicate',normaliseSelection(value),{},asGroup);
    if(data)toast('Duplicated');
    return data?.copied;
  });
}
export function deleteSelection(value, {finishSelection=false, marquee=value===undefined && marqueeSelected}={}) {
  value ??= getSelection();
  if(blocked(value))return;
  const clean=normaliseSelection(value),items=entries(clean);
  if(!items.length)return;
  const slug=state.project?.slug;
  const remove=async()=>{
    if(state.project?.slug!==slug || blocked(clean) || !items.every(record))return;
    const name=items.length===1?`“${record(items[0]).name}”`:`${items.length} selected items`;
    const container = items.length===1 && clean.areas.length===1 && areaById(clean.areas[0]);
    const hasChildren = !marquee && clean.areas.some(id => state.areas.some(a=>a.parent===id) || state.artworks.some(a=>a.area===id));
    let keep = false;
    if (container && hasChildren) {
      const destination = areaById(container.parent)?.name;
      const message = destination ? `Kept contents move to “${destination}”.` : 'Kept regions move to the top level. Kept drawings become unassigned.';
      const result = await confirmBox(`Delete ${name}?`,message,{ok:'Delete contents',alternative:'Keep contents'});
      if (!result) return;
      keep = result === 'alternative';
    } else if (hasChildren && !await confirmBox(`Delete ${name}?`, 'Their enclosed regions and drawings will also be deleted.')) return;
    if(state.project?.slug!==slug||blocked(clean))return;
    if(affectsDraft(clean))generators.stopPreview();
    const clearPreview=clean.areas.length||!clean.artworks.length?null:previewDrawingDelete(slug,clean.artworks);
    try{
      const data=await update(keep ? '/api/contents/delete-keep-contents' : '/api/contents/delete',clean);
      if(data && state.project?.slug===slug){
        for(const entry of submittedSketches){
          if(entry.slug===slug && entry.id && !data.artworks.some(a=>a.id===entry.id))submittedSketches.delete(entry);
        }
        syncSelection();notify(finishSelection);return true;
      }
    }finally{clearPreview?.();}
  };
  return guard(()=>clean.groups.length?queueParameterEdit(remove):remove());
}
export function moveSelection(target,value=getSelection()) {
  const clean=normaliseSelection(value);
  if(blocked(clean)||!valid(clean,target))return;
  return guard(async()=>{
    const slug=state.project?.slug;
    saving=true;
    if(affectsDraft(clean))generators.stopPreview();
    hooks.onRender?.();
    try {
      for(const item of entries(clean)) {
        if(state.project?.slug!==slug)return;
        if(parent(item)===target)continue;
        const path=item.kind==='art'?`/api/artwork/${item.id}/area`:`/api/areas/${item.id}/parent`;
        const body=item.kind==='art'?{area:target}:{parent:target};
        const data=await api(path,'PUT',body);
        if(state.project?.slug!==slug)return;
        applyProjectState(data);
      }
      hooks.onReveal?.(target);
      await hooks.onChanged?.();
      toast(`Moved to ${areaById(target)?.name || 'container'}`);
    }finally{saving=false;hooks.onRender?.();}
  });
}

function sourceFor(item) {
  const selected=getSelection();
  return entries(selected).some(other=>key(other)===key(item))?selected:
    item.kind==='area'?{areas:[item.id],artworks:[]}:{areas:[],artworks:[item.id]};
}
export function renameItem(item) {
  const owner=record(item);
  if (!owner || saving || plotLocks(item.kind,item.id)) return;
  const slug=state.project.slug;
  const type=item.kind==='art' ? 'drawing' : owner.kind || (owner.parent ? 'region' : 'paper');
  return guard(async()=>{
    const name=await promptBox(`Rename this ${type}`,owner.name);
    if (!name || name===owner.name || state.project?.slug!==slug || !record(item) || saving || plotLocks(item.kind,item.id)) return;
    const resource=item.kind==='art' ? 'artwork' : 'areas';
    const data=await api(`/api/${resource}/${item.id}/name`,'PUT',{name});
    if (applyProjectState(data)) await hooks.onChanged?.();
  });
}

export function openActions(value=getSelection(),opener=null,{openedDuringTouch=false,rowItem=null}={}) {
  const items=entries(value);
  if(blocked(value)||!items.length)return;
  dialog?.close();
  dialog=document.createElement('dialog');dialog.className='contents-actions';
  const title=text('h3',null,items.length===1?record(items[0]).name:`${items.length} selected`);
  title.id='contents-actions-title';dialog.setAttribute('aria-labelledby',title.id);
  // showModal runs native autofocus before returning. Give it a neutral target
  // up front so opening the actions never activates the destination picker.
  title.tabIndex=-1;
  title.autofocus=true;
  const field=text('label','field','Move to');
  const select=text('select');select.id='contents-destination';
  for(const area of state.areas.filter(a=>valid(value,a.id))) {
    const option=text('option',null,`${'— '.repeat(area.depth)}${area.name}`);option.value=area.id;select.append(option);
  }
  select.disabled=!select.options.length;
  if(select.disabled)select.append(text('option',null,'No other containers'));
  field.append(select);
  const buttons=text('div','contents-action-buttons');
  const action=(label,fn,cls='')=>{const b=text('button',cls,label);b.type='button';b.onclick=()=>{dialog.close();fn();};buttons.append(b);return b;};
  const move=action('Move',()=>moveSelection(select.value,value),'solid');move.disabled=select.disabled;
  const nameTarget=rowItem || (items.length===1 ? items[0] : null);
  if (value.groups?.length) {field.hidden=true;move.hidden=true;}
  if (!value.groups?.length && nameTarget) action(items.length===1 ? 'Rename' : 'Rename this item',()=>renameItem(nameTarget));
  if(!value.groups?.length)action('Duplicate',()=>duplicateSelection(value));
  action('Delete',()=>deleteSelection(value,{marquee:marqueeSelected && items.length===selectedAreas.size+state.picked.size+selectedGroups.size &&
    items.every(item=>selectionSet(item.kind).has(item.id))}),'danger');
  if(!value.groups?.length)action('Save collection',()=>saveCollection(value));
  action('Cancel',()=>{});
  dialog.append(title,field,buttons);document.body.append(dialog);
  const node=dialog;
  node.addEventListener('close',()=>{node.remove();if(dialog===node)dialog=null;if(opener?.isConnected&&!$('modal').classList.contains('show'))opener.focus({preventScroll:true});});
  const onBackdrop=ev=>{const r=node.getBoundingClientRect();return ev.target===node&&(ev.clientX<r.left||ev.clientX>r.right||ev.clientY<r.top||ev.clientY>r.bottom);};
  let backdropPressed=false;
  node.addEventListener('pointerdown',ev=>{openedDuringTouch=false;backdropPressed=onBackdrop(ev);});
  // Lifting the finger that opened the dialog can send compatibility mouse
  // events to the label or action now under it. Only a new press belongs here.
  if(openedDuringTouch) {
    const ignoreRelease=ev=>{
      if(openedDuringTouch&&ev.detail>0){ev.preventDefault();ev.stopImmediatePropagation();}
    };
    for(const type of ['mousedown','mouseup','click'])node.addEventListener(type,ignoreRelease,true);
  }
  node.addEventListener('click',ev=>{if(backdropPressed&&onBackdrop(ev))node.close();backdropPressed=false;});
  node.showModal();
}

export function decorate(node,item) {
  const handle=text('button','contents-handle','⠿');handle.type='button';
  handle.title=`Move or edit ${record(item).name}`;handle.setAttribute('aria-label',handle.title);handle.disabled=blocked(sourceFor(item));
  handle.onclick=ev=>{ev.stopPropagation();if(!suppressClick)openActions(sourceFor(item),handle,{rowItem:item});};
  node.append(handle);
}
export const isDragging = () => !!gesture;
export const isBusy = busy;
function clearDrag() {
  const active=gesture?.active;
  if(gesture?.frame)cancelAnimationFrame(gesture.frame);
  gesture=null;ghost?.remove();ghost=null;
  $('plan-tree')?.querySelectorAll('.drop-valid,.drop-target,.drag-source').forEach(n=>n.classList.remove('drop-valid','drop-target','drag-source'));
  document.body.classList.remove('contents-dragging');
  if(active){suppressClick=true;setTimeout(()=>{suppressClick=false;},0);hooks.onRender?.();}
}
function aim(x,y) {
  if(!gesture?.active)return;
  gesture.x=x;gesture.y=y;
  const row=document.elementFromPoint(x,y)?.closest('#plan-tree [data-area]');
  gesture.target=row&&valid(gesture.value,row.dataset.area)?row.dataset.area:null;
  $('plan-tree').querySelectorAll('.drop-target').forEach(n=>n.classList.remove('drop-target'));
  if(gesture.target)row.classList.add('drop-target');
  ghost.style.left=`${Math.max(8,Math.min(x+12,innerWidth-180))}px`;ghost.style.top=`${Math.max(8,y-42)}px`;
  ghost.textContent=gesture.target?`Move to ${areaById(gesture.target).name}`:`Move ${gesture.name}`;
}
function scrollDrag() {
  if(!gesture?.active)return;
  const tree=$('plan-tree'),r=tree.getBoundingClientRect(),y=gesture.y;
  if(y<r.top+38)tree.scrollTop-=10;else if(y>r.bottom-38)tree.scrollTop+=10;
  aim(gesture.x,gesture.y);gesture.frame=requestAnimationFrame(scrollDrag);
}
export function wire(options) {
  hooks=options;
  const tree=$('plan-tree');
  tree.addEventListener('click',ev=>{if(suppressClick){ev.preventDefault();ev.stopImmediatePropagation();}},true);
  tree.addEventListener('pointerdown',ev=>{
    if(busy()||ev.button!==0)return;
    const row=ev.target.closest('[data-art],[data-area]');if(!row)return;
    const handle=ev.target.closest('.contents-handle');
    if(ev.pointerType!=='mouse'&&!handle)return;
    if(!handle&&ev.target.closest('button,input,select,a'))return;
    const item=row.dataset.art?{kind:'art',id:row.dataset.art}:{kind:'area',id:row.dataset.area};
    gesture={id:ev.pointerId,startX:ev.clientX,startY:ev.clientY,x:ev.clientX,y:ev.clientY,value:sourceFor(item),name:record(item).name,row};
  });
  window.addEventListener('pointermove',ev=>{
    if(!gesture||gesture.id!==ev.pointerId)return;
    if(!gesture.active&&Math.hypot(ev.clientX-gesture.startX,ev.clientY-gesture.startY)<7)return;
    ev.preventDefault();
    if(!gesture.active){
      tree.setPointerCapture(ev.pointerId);
      gesture.active=true;document.body.classList.add('contents-dragging');gesture.row.classList.add('drag-source');
      tree.querySelectorAll('[data-area]').forEach(n=>n.classList.toggle('drop-valid',valid(gesture.value,n.dataset.area)));
      ghost=text('div','contents-drag-label');ghost.setAttribute('aria-hidden','true');document.body.append(ghost);
      gesture.frame=requestAnimationFrame(scrollDrag);
    }
    aim(ev.clientX,ev.clientY);
  });
  window.addEventListener('pointerup',ev=>{
    if(!gesture||gesture.id!==ev.pointerId)return;
    const {active,target,value}=gesture;clearDrag();
    if(active){ev.preventDefault();if(target)moveSelection(target,value);}
  });
  window.addEventListener('pointercancel',clearDrag);
  // Touch begins with implicit capture on the handle. Moving that capture to
  // the stable tree emits a bubbled loss from the handle, not a canceled drag.
  tree.addEventListener('lostpointercapture',ev=>{if(ev.target===tree&&gesture)clearDrag();});
  window.addEventListener('keydown',ev=>{if(ev.key==='Escape'&&gesture){ev.preventDefault();clearDrag();}},true);
}
