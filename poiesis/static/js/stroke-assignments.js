// Owners are keyed by stroke identity while reviewing. Color remains stable
// when removing a destination or bringing it back during the same review.
import {smallestContainer,bounds} from './resize-geometry.js';
import {$} from './api.js';
import * as stage from './stage.js';

export function assignments(lines,areas,initial,onChange){
  areas=structuredClone(areas);
  const legend=$('assignment-destinations');
  const owners=new Map(), colors=new Map();
  let focus, targets=null, subset=[];
  const areaById=new Map(areas.map(area=>[area.id,area]));
  function automatic(){
    for(const line of lines)owners.set(line,smallestContainer(line,areas)?.id ?? null);
    focus=undefined;targets=null;
  }
  automatic();
  if(initial)for(const [line,id] of initial)owners.set(line,id);
  function groups(){
    const result=new Map();
    for(const line of lines){
      const id=owners.get(line);
      if(!result.has(id))result.set(id,[]);
      result.get(id).push(line);
    }
    return result;
  }
  function color(id){
    if(!colors.has(id))colors.set(id,'hsl('+Math.round((206+colors.size*137.508)%360)+' 75% 42%)');
    return colors.get(id);
  }
  function assign(id){
    for(const line of subset)owners.set(line,id);
    targets=null;focus=id;subset=[];onChange();
  }
  function render(){
    const byOwner=groups();
    legend.replaceChildren();
    $('freehand-message').textContent=targets?'Choose a destination for the selected strokes':'Tap a destination to highlight its strokes, or lasso strokes to reassign.';
    for(const id of targets || byOwner.keys()){
      const area=areaById.get(id);
      const button=document.createElement('button'), swatch=document.createElement('i');
      swatch.style.setProperty('--swatch',color(id));button.append(swatch);
      button.append((area?.name || 'Canvas')+(targets?'':' · '+byOwner.get(id).length));
      button.setAttribute('aria-pressed',String(focus===id));
      button.onclick=()=>{if(targets)assign(id);else{focus=focus===id?undefined:id;onChange();}};
      legend.append(button);
    }
  }
  return {groups,color,owners,automatic,render,area:id=>areaById.get(id),
    opacity(id){return focus===undefined || id===focus?1:.27;},
    choose(selected){
      subset=selected;
      const points=selected.flat();
      targets=areas.filter(area=>smallestContainer(points,[area])).map(a=>a.id);
      targets.push(null);render();
    },
    pick(point,event){
      if(!targets)return false;
      const label=[...document.querySelectorAll('#canvas-names [data-key^="area:"]')].reverse().find(node=>{
        const r=node.getBoundingClientRect();
        return targets.includes(node.dataset.key.slice(5)) && event.clientX>=r.left && event.clientX<=r.right && event.clientY>=r.top && event.clientY<=r.bottom;
      });
      if(label){assign(label.dataset.key.slice(5));return true;}
      const candidate=smallestContainer([point],areas.filter(a=>targets.includes(a.id)));
      assign(candidate?.id ?? null);return true;
    },
    fit(){
      const points=[];
      for(const [id,strokes] of groups()){
        const area=areaById.get(id);
        if(area)points.push(...(area.boundary || area.quad));
        else for(const line of strokes)for(const p of line)points.push(p);
      }
      const box=bounds(points);if(box)stage.fitView(box);
    }
  };
}
