import {$} from './api.js';
import {button,node} from './parameter-data.js';

const categories={
  'Inputs':['slider','xy','panel','variable','capture'],
  'Photo to drawing':['photo_waves','photo_spiral','photo_stipple','photo_scribble'],
  'Effects':['fx_fluted_glass','fx_grid','fx_crop','fx_perlin','fx_warp'],
  'Elements':['element_image','photo_sample','contents','ink','wording','field'],
  'Strokes':['draw','move','copies','split','map_ink'],
  'Lists and trees':['merge','item','branch','flatten','graft','simplify'],
  'Calculation':['negate','python','tree_python'],
  'Outputs':['readout','output']
};
export function graphPicker(getCatalog,add){
  const picker=$('vg-picker'),search=$('vg-search'),list=$('vg-results'),trigger=$('vg-add');
  let position=null,anchor=null;
  function close(){
    picker.hidden=true;trigger.setAttribute('aria-expanded','false');
  }
  function choose(kind){
    close();add(kind,position);$('vg-view').focus({preventScroll:true});
  }
  function results(){
    const query=search.value.toLowerCase().trim(),catalog=getCatalog();
    const available=Object.keys(catalog).filter(k=>k!=='placed_program');
    const other=available.filter(k=>!Object.values(categories).flat().includes(k));
    list.replaceChildren();
    for(const [name,kinds] of Object.entries({...categories,Other:other})){
      const matches=kinds.filter(k=>catalog[k] && (catalog[k].title+' '+k+' '+name).toLowerCase().includes(query));
      if(!matches.length)continue;
      const section=node('details');section.open=!!query;
      section.append(node('summary',name));
      for(const kind of matches){
        const action=button(catalog[kind].title,()=>choose(kind));
        action.dataset.kind=kind;section.append(action);
      }
      list.append(section);
    }
    if(!list.childElementCount)list.append(node('p','No matching components'));
  }
  function place(){
    if(picker.hidden)return;
    const pane=$('vg-safe-frame').getBoundingClientRect(),viewport=window.visualViewport;
    const top=viewport?.offsetTop || 0,left=viewport?.offsetLeft || 0;
    const bottom=top+(viewport?.height || innerHeight),right=left+(viewport?.width || innerWidth);
    const bounds={left:Math.max(left,pane.left)+4,top:Math.max(top,pane.top)+4,
      right:Math.min(right,pane.right)-4,bottom:Math.min(bottom,pane.bottom)-4};
    const button=trigger.getBoundingClientRect();
    const width=Math.max(0,Math.min(296,bounds.right-bounds.left));
    const y=anchor?.[1] ?? button.bottom+5;
    const height=Math.max(0,Math.min(330,bounds.bottom-bounds.top));
    picker.style.width=width+'px';picker.style.maxHeight=height+'px';
    picker.style.left=Math.max(bounds.left,Math.min(anchor?.[0] ?? button.right-width,bounds.right-width))+'px';
    picker.style.top=Math.max(bounds.top,Math.min(y,bounds.bottom-picker.offsetHeight))+'px';
  }
  window.visualViewport?.addEventListener('resize',place);
  window.visualViewport?.addEventListener('scroll',place);
  window.addEventListener('resize',place);
  function open(at=null,screen=null){
    position=at;anchor=screen;picker.hidden=false;trigger.setAttribute('aria-expanded','true');search.value='';results();place();
    if(screen)search.focus({preventScroll:true});else list.querySelector('summary')?.focus({preventScroll:true});
  }
  trigger.onclick=()=>picker.hidden?open():close();
  $('vg-picker-close').onclick=close;
  search.oninput=()=>{results();place();};
  list.addEventListener('toggle',place,true);
  picker.onkeydown=e=>{
    if(e.key==='Escape'){e.stopPropagation();close();trigger.focus();return;}
    const items=[...list.querySelectorAll('summary,button')].filter(el=>el.getClientRects().length && (!el.matches('button') || el.parentElement.open));
    const index=items.indexOf(document.activeElement);
    if(e.key==='ArrowDown' || e.key==='ArrowUp'){
      e.preventDefault();items[Math.max(0,Math.min(items.length-1,index+(e.key==='ArrowDown'?1:-1)))]?.focus();
    }else if(e.key==='Enter' && e.target===search){
      e.preventDefault();
      if(search.value.trim()){
        const exact=items.find(el=>el.matches('button') && el.textContent.toLowerCase()===search.value.trim().toLowerCase());
        (exact || list.querySelector('button'))?.click();
      }else items[0]?.focus();
    }
  };
  document.addEventListener('pointerdown',e=>{
    if(!picker.hidden && !picker.contains(e.target) && !trigger.contains(e.target))close();
  },true);
  return {open,close};
}
