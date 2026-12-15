// Groups own membership and captions. Frames are derived from the displayed cards.
import {$} from './api.js';
import {node,button} from './parameter-data.js';

import {selectionToolbarPosition,moveArrows} from './selection-tools.js';
import {icon} from './icons.js';

export function graphAction(label, symbol, run){
  const action=button('',run);
  action.title=label;action.setAttribute('aria-label',label);action.append(icon(symbol));
  return action;
}

export function graphGroups(getGraph, makeId, commit, clearInspector, reveal, editSelection){
  const plane=$('vg-plane'), tools=$('vg-group-tools');
  let picking=false, editing=null, current=null, chosen=new Set(), rectangle=null;
  const groups=()=>getGraph()?.groups || [];
  const group=id=>groups().find(g=>g.id===id);
  const parent=id=>groups().find(g=>g.members.includes(id));
  const members=id=>group(id)?.members.flatMap(members) || [id];
  function parents(id){
    const chain=[];
    for(let p=parent(id);p;p=parent(p.id))chain.push(p.id);
    return chain;
  }
  function roots(ids){
    const set=new Set(ids);
    return [...set].filter(id=>!parents(id).some(p=>set.has(p)));
  }
  function prune(){
    const graph=getGraph();
    let empty;
    while((empty=groups().find(g=>!g.members.length))){
      const owner=parent(empty.id);
      if(owner)owner.members=owner.members.filter(id=>id!==empty.id);
      graph.groups=graph.groups.filter(g=>g!==empty);
    }
  }
  function forget(id){
    const owner=parent(id);
    if(owner)owner.members=owner.members.filter(k=>k!==id);
    prune();
  }
  function mark(){
    for(const el of plane.querySelectorAll('[data-id]')){
      el.classList.toggle('vg-picked',chosen.has(el.dataset.id) || current===el.dataset.id);
    }
  }
  const safe=$('vg-safe-frame'),overlays=tools.parentElement,frame=$('vg-selection-frame');
  const handle=$('vg-selection-move');
  handle.querySelector('path').setAttribute('d',moveArrows);
  function floatTools(active){
    tools.classList.toggle('selection-actions',active);
    tools.setAttribute('role',active?'toolbar':'region');
    if(active && tools.parentElement!==safe)safe.append(tools);
    if(!active && tools.parentElement!==overlays)overlays.insertBefore(tools,$('vg-issues'));
    frame.hidden=!active;
    tools.style.visibility='';
  }
  function positionSelection(){
    if(!tools.classList.contains('selection-actions'))return;
    const boxes=[...plane.querySelectorAll('.vg-picked')].map(el=>el.getBoundingClientRect());
    frame.hidden=!boxes.length;
    if(!boxes.length){tools.style.visibility='hidden';return;}
    const box={left:Math.min(...boxes.map(b=>b.left))-3,right:Math.max(...boxes.map(b=>b.right))+3,
      top:Math.min(...boxes.map(b=>b.top))-3,bottom:Math.max(...boxes.map(b=>b.bottom))+3};
    const view=plane.parentElement.getBoundingClientRect(),host=safe.getBoundingClientRect();
    Object.assign(frame.style,{left:box.left-view.left+'px',top:box.top-view.top+'px',
      width:box.right-box.left+'px',height:box.bottom-box.top+'px'});
    const limits={left:host.left+2,right:host.right-2,top:safe.querySelector('header').getBoundingClientRect().bottom+4,
      bottom:overlays.getBoundingClientRect().top-2};
    tools.style.visibility=box.right<limits.left || box.left>limits.right || box.top>limits.bottom || box.bottom<limits.top?'hidden':'';
    const pos=selectionToolbarPosition(box,limits,tools.offsetWidth,tools.offsetHeight);
    tools.style.left=pos.left-host.left+'px';tools.style.top=pos.top-host.top+'px';
  }
  function toolsForSelection(){
    tools.replaceChildren();
    tools.hidden=!picking && !current;
    plane.parentElement.classList.toggle('vg-selecting',picking);
    mark();
    const single=current || (chosen.size===1 && group([...chosen][0])?.id);
    floatTools(!editing && !!(current || chosen.size));
    if(editing){
      tools.append(node('span','Members of '+(group(editing).caption || 'unnamed group')+' · '+chosen.size+' selected'));
      const apply=button('Apply members',applyMembers);apply.disabled=!chosen.size;
      tools.append(apply,button('Cancel',()=>openGroup(editing)));
    }else if(single){
      tools.append(graphAction('Rename','rename',()=>captionForm(group(single))),graphAction('Edit members','settings',()=>{
        editing=single;current=null;picking=true;chosen=new Set(group(editing).members);toolsForSelection();
      }),graphAction('Ungroup','ungroup',()=>ungroup(single)),graphAction('Group inside new group','group',()=>createGroup([single])));
      if(picking)tools.append(graphAction('Cancel','dismiss',reset));
    }else if(picking){
      if(chosen.size)tools.append(graphAction('Group','group',()=>createGroup(chosen)),graphAction('Cancel','dismiss',reset));
      else tools.append(node('span','Select components or group captions'),button('Cancel',reset));
    }
    const ids=single?[single]:[...chosen];
    if(!editing && ids.length){
      tools.append(graphAction('Duplicate selection','duplicate',()=>editSelection(ids,true)),
        graphAction('Delete selection','delete',()=>editSelection(ids,false)));
    }
    positionSelection();
  }
  function reset(){
    picking=false;current=null;editing=null;chosen.clear();clearBox();toolsForSelection();
  }
  function clearSelection(){
    reset();clearInspector();
  }
  function openGroup(id){
    clearSelection();current=id;toolsForSelection();
  }
  function finishEdit(id){
    commit();render();openGroup(id);
    reveal(plane.querySelector('[data-group-grip="'+CSS.escape(id)+'"]'));
  }
  function startSelect(initial){
    clearInspector();picking=true;chosen=new Set(initial);editing=current=null;toolsForSelection();
  }
  function allowed(id){
    return id && (!editing || (id!==editing && !parents(editing).includes(id)));
  }
  function pick(id,additive=false,prior=null){
    if(!picking)startSelect(additive && prior?[prior]:[]);
    if(allowed(id)){
      if(chosen.has(id))chosen.delete(id);
      else {
        // A subgroup represents all its members when selected as a unit.
        for(const other of chosen)if(parents(id).includes(other) || parents(other).includes(id))chosen.delete(other);
        chosen.add(id);
      }
    }
    if(!chosen.size && !editing)reset();else toolsForSelection();
  }
  function box(a,b){
    if(!rectangle){rectangle=node('div');rectangle.className='vg-marquee';plane.append(rectangle);}
    Object.assign(rectangle.style,{left:Math.min(a[0],b[0])+'px',top:Math.min(a[1],b[1])+'px',
      width:Math.abs(a[0]-b[0])+'px',height:Math.abs(a[1]-b[1])+'px'});
  }
  function clearBox(){rectangle?.remove();rectangle=null;}
  function finishBox(additive,prior){
    if(!rectangle)return;
    const r=rectangle.getBoundingClientRect();
    const enclosed=[...plane.querySelectorAll('[data-id]')].filter(el=>{
      const b=el.getBoundingClientRect();
      return allowed(el.dataset.id) && b.left>=r.left-0.1 && b.top>=r.top-0.1 && b.right<=r.right+0.1 && b.bottom<=r.bottom+0.1;
    }).map(el=>el.dataset.id);
    if(!picking)startSelect(additive && prior?[prior]:[]);
    chosen=new Set(roots(additive || editing?[...chosen,...enclosed]:enclosed));
    if(!chosen.size && !editing)reset();else toolsForSelection();
  }
  function createGroup(selection){
    const items=roots(selection),selected=new Set(items);
    const common=parents(items[0]).find(p=>items.every(k=>parents(k).includes(p)));
    for(const g of groups())g.members=g.members.filter(k=>!selected.has(k));
    const id=makeId();
    (getGraph().groups??=[]).push({id,caption:'',members:items});
    if(common)group(common).members.push(id);
    prune();finishEdit(id);
  }
  function captionForm(existing){
    floatTools(false);
    const form=node('form'),input=node('input');
    input.type='text';input.maxLength=240;input.placeholder='Group caption (optional)';
    input.setAttribute('aria-label','Group caption');input.value=existing.caption;
    const submit=node('button','Save caption');submit.type='submit';
    form.append(input,submit,button('Cancel',toolsForSelection));
    form.onsubmit=e=>{
      e.preventDefault();existing.caption=input.value.trim();finishEdit(existing.id);
    };
    tools.replaceChildren(form);input.focus();input.select();
  }
  function applyMembers(){
    const target=group(editing),owner=parent(editing);
    const items=roots(chosen),removed=target.members.filter(k=>!chosen.has(k));
    // Removed members return to the surrounding group, or to the graph root.
    for(const g of groups())g.members=g.members.filter(k=>!chosen.has(k));
    target.members=items;
    if(owner)owner.members.push(...removed);
    prune();finishEdit(target.id);
  }
  function ungroup(id){
    const old=group(id),owner=parent(id);
    if(owner)owner.members=owner.members.flatMap(k=>k===id?old.members:[k]);
    getGraph().groups=groups().filter(g=>g!==old);
    commit();reset();render();
  }
  const observer=new ResizeObserver(layout);
  function layout(){
    if(!getGraph() || !plane.offsetWidth)return;
    const frames=new Map([...plane.querySelectorAll('[data-id]')].map(el=>[el.dataset.id,el]));
    const done=new Set();
    function place(g){
      if(done.has(g.id))return;
      const el=frames.get(g.id);if(!el)return;
      const children=g.members.map(id=>{const sub=group(id);if(sub)place(sub);return frames.get(id);});
      if(children.some(child=>!child))return;
      const x=Math.min(...children.map(c=>c.offsetLeft))-12;
      const y=Math.min(...children.map(c=>c.offsetTop))-8;
      const right=Math.max(...children.map(c=>c.offsetLeft+c.offsetWidth))+12;
      const bottom=Math.max(...children.map(c=>c.offsetTop+c.offsetHeight))+12;
      el.style.width=right-x+'px';
      const top=y-el.firstChild.offsetHeight-2;
      Object.assign(el.style,{left:x+'px',top:top+'px',height:bottom-top+'px'});
      done.add(g.id);
    }
    for(const g of groups())place(g);
    positionSelection();
  }
  function render(){
    observer.disconnect();
    plane.querySelectorAll('.vg-group').forEach(el=>el.remove());
    const ordered=[...groups()].sort((a,b)=>parents(a.id).length-parents(b.id).length);
    for(const g of ordered){
      const el=node('div');el.className='vg-group';el.dataset.id=g.id;
      const caption=button(g.caption,()=>openGroup(g.id));caption.dataset.groupGrip=g.id;
      if(!g.caption)caption.setAttribute('aria-label','Unnamed group');
      el.append(caption);plane.insertBefore(el,$('vg-wires'));observer.observe(caption);
    }
    plane.querySelectorAll('.vg-card').forEach(el=>observer.observe(el));
    mark();layout();
  }
  return {picking:()=>picking,editingMembers:()=>!!editing,pick,box,clearBox,finishBox,reset,clearSelection,openGroup,startSelect,positionSelection,selectedRoots:()=>current?[current]:[...chosen],isPicked:id=>chosen.has(id),members,group,parent,forget,render,layout};
}
