import {el} from './api.js';
import {matrixInkHint} from './fret-matrix.js';
const names={'#000000':'Black','#FF0000':'Red','#AA7733':'Amber','#EEBB00':'Gold',
  '#007744':'Teal','#44CC66':'Green','#2299DD':'Sky','#EE7700':'Orange',
  '#0055BB':'Blue','#6644AA':'Purple','#BB77FF':'Lavender','#AA2255':'Burgundy','#FF66AA':'Pink'};
const penName=color=>names[color.toUpperCase()]||color;

export function layers(lines,runs){
  if(!runs?.length)return [['#000000',lines]];
  let offset=0;
  return runs.map(([color,n])=>{
    const start=offset;
    offset+=n;
    return [color,lines.slice(start,offset)];
  });
}

// Each pass is an independent job. The next pen always requires an explicit click.
export function choosePens(plan,previous,artworks=[]){
  if(!plan?.pieces.some(p=>p.plot_runs?.length))return Promise.resolve({colors:null});
  const inks=new Map(), hints=new Map();
  const sources=new Map(artworks.map(a=>[a.id,a]));
  for(const p of plan.pieces){
    for(const [color,paths] of layers(p.outputPaths,p.plot_runs)){
      if(!paths.length)continue;
      // A shared source color only gets a hint if every drawing agrees.
      const hint=matrixInkHint(sources.get(p.artwork),color);
      hints.set(color,hints.has(color)&&hints.get(color)!==hint?'':hint);
      if(!inks.has(color))inks.set(color,[]);
      inks.get(color).push(paths);
    }
  }
  const palette=[...inks.keys()];
  const mapping=previous?.mapping || new Map(palette.map(c=>[c,c]));
  const finished=previous?.finished || new Set();
  const dialog=document.createElement('dialog');
  dialog.className='matrix-editor pen-passes';
  dialog.innerHTML=`<h3>Pen passes</h3><p>Assign matching pens to draw colors together. Each pass ends before you change pens.</p>
    <div class="pen-layout"><div class="pen-map"></div><div>
    <div class="matrix-modes" role="group" aria-label="Preview">
      <button type="button" data-preview="all">All pens</button>
      <button type="button" data-preview="single">This pen</button>
    </div>
    <div class="pen-preview"></div>
    <label>Load pen <select aria-label="Load pen"></select></label><p class="pen-count"></p></div></div>
    <div class="matrix-summary"><button>Cancel</button><button>All in one pen</button><button>Plot this pen</button></div>`;
  const maps=dialog.querySelector('.pen-map'),choice=dialog.querySelector('select');
  const [cancel,all,start]=dialog.querySelectorAll('.matrix-summary button');
  const [combined,single]=dialog.querySelectorAll('[data-preview]');
  let showAll=!finished.size;
  combined.onclick=()=>{showAll=true;preview()};
  single.onclick=()=>{showAll=false;preview()};
  const svg=el('svg',{fill:'none','stroke-width':.014,'stroke-linecap':'round'});
  dialog.querySelector('.pen-preview').append(svg);
  const groups=new Map();
  let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
  for(const [color,chunks] of inks){
    const group=el('g',{});
    for(const paths of chunks){
      for(const line of paths)for(const [x,y] of line){
        l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
      }
      group.append(el('path',{d:paths.map(line=>'M'+line.map(pt=>pt.join(',')).join('L')).join(' ')}));
    }
    groups.set(color,group);svg.append(group);
    const label=document.createElement('label'),select=document.createElement('select');
    label.textContent=penName(color)+(hints.get(color)?' · '+hints.get(color):'');
    select.setAttribute('aria-label','Pen for '+label.textContent);
    select.style.borderLeft='6px solid '+mapping.get(color);
    label.style.borderLeft='6px solid '+color;
    for(const pen of palette)select.add(new Option(penName(pen),pen));
    select.value=mapping.get(color);
    select.disabled=finished.size>0;
    select.onchange=()=>{mapping.set(color,select.value);select.style.borderLeftColor=select.value;refresh()};
    label.append(select);maps.append(label);
  }
  svg.setAttribute('viewBox',[l-.1,t-.1,r-l+.2,b-t+.2].join(' '));
  function preview(){
    choice.style.borderLeft='6px solid '+choice.value;
    combined.setAttribute('aria-pressed',String(showAll));
    single.setAttribute('aria-pressed',String(!showAll));
    for(const [color,g] of groups){
      g.setAttribute('stroke',mapping.get(color));
      g.style.opacity=showAll||mapping.get(color)===choice.value?'1':'.09';
    }
  }
  function refresh(){
    const selected=choice.value;
    choice.replaceChildren();
    const pens=new Set(mapping.values());
    for(const pen of pens)if(!finished.has(pen))choice.add(new Option(penName(pen),pen));
    if(pens.has(selected)&&!finished.has(selected))choice.value=selected;
    dialog.querySelector('.pen-count').textContent=finished.size+' of '+pens.size+' pens complete';
    preview();
  }
  choice.onchange=preview;refresh();
  all.hidden=finished.size>0;
  return new Promise(resolve=>{
    const close=value=>{resolve(value);dialog.close();dialog.remove()};
    cancel.onclick=()=>close(null);
    dialog.oncancel=e=>{e.preventDefault();close(null)};
    all.onclick=()=>close({colors:null});
    start.onclick=()=>{
      const pen=choice.value;
      finished.add(pen);
      close({colors:palette.filter(c=>mapping.get(c)===pen),
        next:choice.options.length>1?{mapping,finished}:null});
    };
    document.body.append(dialog);dialog.showModal();
  });
}
