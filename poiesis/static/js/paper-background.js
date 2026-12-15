import {$,api,el,guard,upload} from './api.js';
import {selectedArea,state,plotLocks} from './store.js';

const full=[[0,0],[1,0],[1,1],[0,1]];
const base=slug=>'/api/projects/'+encodeURIComponent(slug);
const imageURL=(slug,asset)=>base(slug)+'/paper-backgrounds/'+encodeURIComponent(asset);
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const session=()=>({slug:state.project.slug,id:selectedArea().id,original:selectedArea().background || null});
let editing=null, dimDraft=null;

export function paperFill(paper){
  if(paper.background)return paper.background.color || null;
  // Studio identifies the sticky-note preset by its 3-inch square extent.
  return paper.extent_in?.every(n=>Math.abs(n-3)*25.4<.05)?'#fff59d':null;
}
export function appendPaperBackground(svg,paper){
  const bg=paper.background;
  if(!bg?.asset)return;
  let href=imageURL(state.project.slug,bg.asset)+'?'+new URLSearchParams({corners:JSON.stringify(bg.corners),rotation:bg.rotation});
  const stack=(paper.effects || []).filter(effect=>effect.enabled);
  if(stack.length) {
    const [a,b,c,d]=paper.quad;
    const edge=(p,q)=>Math.hypot(...sub(p,q));
    const extent=[edge(a,b)+edge(c,d),edge(a,d)+edge(b,c)].map(n=>n.toFixed(7));
    const version=JSON.stringify([bg.asset,bg.corners,bg.rotation,extent,stack]);
    // Grid effects can contain 10,000 cell indices. Keep the resource URL short.
    let hash=2166136261;
    for(let i=0;i<version.length;i++) hash=Math.imul(hash^version.charCodeAt(i),16777619);
    href=base(state.project.slug)+'/images/'+encodeURIComponent(paper.id)+'/render?v='+(hash>>>0).toString(36);
  }
  const dim=dimDraft?.id===paper.id && dimDraft.slug===state.project.slug?dimDraft.value:bg.dim;
  const layer=el('g',{'data-area':paper.id,'data-paper-background':paper.id,opacity:1-dim,'pointer-events':'none'});
  const [a,b,c,d]=paper.quad;
  function draw(x,y,origin,tri,index){
    const group=el('g',{});
    if(tri){
      const id='paper-reference-'+paper.id+'-'+index;
      const clip=el('clipPath',{id});
      clip.append(el('polygon',{points:tri.map(p=>p.join(',')).join(' ')}));
      layer.append(clip);group.setAttribute('clip-path','url(#'+id+')');
    }
    group.append(el('image',{href,width:1,height:1,preserveAspectRatio:'none',transform:'matrix('+[...x,...y,...origin].join(' ')+')'}));
    layer.append(group);
  }
  const dx=sub(b,a),dy=sub(d,a);
  if(Math.hypot(...sub(sub(c,d),dx))<1e-7)draw(dx,dy,a);
  else{draw(dx,sub(c,b),a,[a,b,c],0);draw(sub(c,d),dy,a,[a,c,d],1);}
  svg.append(layer);
}
export function renderPaperBackground(area){
  $('paper-background').hidden=area?.kind!=='paper';
  if(area?.kind!=='paper')return;
  const bg=area.background;
  for(const id of ['paper-photo-edit','paper-photo-dimmer'])$(id).hidden=!bg?.asset;
  $('paper-photo-remove').hidden=!bg || !!area.reference_photo;
  $('paper-solid-color').closest('label').hidden=!!area.reference_photo;
  $('paper-photo-add').hidden=!!area.reference_photo;
  $('paper-photo-edit').hidden=!bg?.asset || !!area.reference_photo;
  $('paper-solid-apply').hidden=!bg?.asset || !!area.reference_photo;
  const picker=$('paper-solid-color'),value=paperFill(area) || '#ffffff';
  const key=JSON.stringify([state.project.slug,area.id,bg,value]);
  if(picker.dataset.saved!==key){picker.dataset.saved=key;picker.value=value;}
  for(const id of ['paper-photo-add','paper-photo-edit','paper-photo-remove','paper-photo-dim','paper-solid-color','paper-solid-apply'])$(id).disabled=plotLocks('area',area.id);
  $('paper-photo-add').textContent=bg?.asset?'Replace photo':'Choose photo';
  if(!dimDraft)$('paper-photo-dim').value=(bg?.dim || 0)*100;
}
export function wirePaperBackground(apply){
  const dialog=$('paper-photo-crop'),source=$('paper-photo-source'),file=$('paper-photo-file'),angle=$('paper-photo-angle');
  let chosen=null,drag=null;
  const pointers=new Map();
  async function save(target,bg){
    const url=base(target.slug)+'/composition',doc=await api(url);
    const area=doc.areas.find(a=>a.id===target.id);
    if(!area || JSON.stringify(area.background || null)!==JSON.stringify(target.original))throw Error('The paper background changed. Reopen it before saving.');
    const known=Object.keys(doc.refs).find(k=>doc.refs[k].id===target.id && doc.refs[k].kind==='area');
    let key=known || 'paper-reference-'+target.id;
    while(!known && doc.refs[key])key+='-';
    await api(url+'/apply','POST',{base_revision:doc.revision,areas:[{key,existing_id:target.id,background:bg}]});
    if(state.project.slug===target.slug)apply(await api('/api/project'));
  }
  async function editor(target,bg){
    const img=new Image();img.src=imageURL(target.slug,bg.asset);await img.decode();
    if(state.project.slug!==target.slug || selectedArea()?.id!==target.id)return;
    const w=img.naturalWidth,h=img.naturalHeight,pad=Math.max(w,h)*.045;
    const fit={x:-pad,y:-pad,w:w+2*pad,h:h+2*pad};
    source.replaceChildren(el('image',{href:img.src,width:w,height:h}));
    const points=bg.corners.map(([x,y])=>[x*w,y*h]);
    const outline=el('polygon',{fill:'none',stroke:'#38caf8','stroke-width':3,'vector-effect':'non-scaling-stroke'});
    source.append(outline);
    const handles=points.map((p,i)=>{
      const g=el('g',{'data-corner':i}),r=pad*.72;
      g.append(el('circle',{r,fill:'#171717',stroke:'white','stroke-width':2,'vector-effect':'non-scaling-stroke'}));
      const label=el('text',{fill:'white','font-size':r,'text-anchor':'middle',dy:'.35em'});label.textContent=['TL','TR','BR','BL'][i];
      g.append(label);source.append(g);return g;
    });
    function render(){
      outline.setAttribute('points',points.map(p=>p.join(',')).join(' '));
      handles.forEach((g,i)=>g.setAttribute('transform','translate('+points[i].join(' ')+') scale('+((editing?.box?.w || fit.w)/fit.w)+')'));
    }
    render();angle.value=bg.rotation;editing={target,bg,points,w,h,render,fit};dialog.showModal();
    viewport(fit);
  }
  function viewport(box){
    const {fit}=editing;
    const zoom=fit.w/box.w;
    editing.box=box;
    source.setAttribute('viewBox',[box.x,box.y,box.w,box.h].join(' '));
    editing.render();
    $('paper-photo-in').disabled=zoom>=16-1e-6;
    $('paper-photo-out').disabled=zoom<=1+1e-6;
  }
  function transform(from,to,factor){
    const {fit,box}=editing,matrix=source.getScreenCTM().inverse();
    const a=new DOMPoint(...from).matrixTransform(matrix),b=new DOMPoint(...to).matrixTransform(matrix);
    const width=Math.max(fit.w/16,Math.min(fit.w,box.w/factor)),ratio=width/box.w;
    if(width===fit.w){viewport(fit);return;}
    const height=box.h*ratio;
    viewport({x:Math.max(fit.x,Math.min(fit.x+fit.w-width,a.x-(b.x-box.x)*ratio)),
      y:Math.max(fit.y,Math.min(fit.y+fit.h-height,a.y-(b.y-box.y)*ratio)),w:width,h:height});
  }
  function centerZoom(factor){
    const r=source.getBoundingClientRect(),center=[r.x+r.width/2,r.y+r.height/2];
    transform(center,center,factor);
  }
  $('paper-photo-in').onclick=()=>centerZoom(1.5);
  $('paper-photo-out').onclick=()=>centerZoom(1/1.5);
  $('paper-photo-fit').onclick=()=>viewport(editing.fit);
  source.addEventListener('wheel',e=>{
    e.preventDefault();const p=[e.clientX,e.clientY];
    transform(p,p,Math.exp(-Math.sign(e.deltaY)*Math.min(1,Math.abs(e.deltaY)*.007)));
  },{passive:false});
  source.onpointerdown=e=>{
    if(!editing || e.button!==0)return;
    e.preventDefault();source.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,[e.clientX,e.clientY]);
    const handle=e.target.closest('[data-corner]');
    drag=pointers.size===1 && handle?Number(handle.dataset.corner):null;
  };
  const midpoint=(a,b)=>a.map((v,i)=>(v+b[i])/2);
  source.onpointermove=e=>{
    if(!pointers.has(e.pointerId))return;
    const old=pointers.get(e.pointerId),next=[e.clientX,e.clientY];
    pointers.set(e.pointerId,next);
    if(pointers.size===2){
      const peer=[...pointers.entries()].find(([id])=>id!==e.pointerId)[1];
      const distance=p=>Math.hypot(...sub(p,peer));
      transform(midpoint(old,peer),midpoint(next,peer),distance(next)/Math.max(.01,distance(old)));
    }else if(pointers.size===1 && drag!==null){
      const p=new DOMPoint(...next).matrixTransform(source.getScreenCTM().inverse());
      editing.points[drag]=[Math.max(0,Math.min(editing.w,p.x)),Math.max(0,Math.min(editing.h,p.y))];editing.render();
    }else if(pointers.size===1)transform(old,next,1);
  };
  source.onlostpointercapture=source.onpointerup=source.onpointercancel=e=>{pointers.delete(e.pointerId);drag=null;};
  dialog.onclose=()=>{editing=drag=null;pointers.clear();};
  const saveColor=()=>guard(async()=>{
    const picker=$('paper-solid-color');
    try{await save(session(),{color:picker.value});}
    catch(error){delete picker.dataset.saved;renderPaperBackground(selectedArea());throw error;}
  });
  $('paper-solid-color').onchange=saveColor;
  $('paper-solid-apply').onclick=saveColor;
  $('paper-photo-add').onclick=()=>{chosen=session();file.click();};
  file.onchange=()=>guard(async()=>{
    const f=file.files[0],target=chosen;file.value='';if(!f)return;
    const {asset}=await upload(base(target.slug)+'/paper-backgrounds',f);
    await editor(target,{asset,corners:full,dim:target.original?.dim || 0,rotation:0});
  });
  $('paper-photo-edit').onclick=()=>guard(()=>{const target=session();return editor(target,target.original);});
  $('paper-photo-cancel').onclick=()=>dialog.close();
  $('paper-photo-done').onclick=()=>guard(async()=>{
    const {target,bg,points,w,h}=editing;
    const button=$('paper-photo-done');button.disabled=true;
    try{await save(target,{...bg,corners:points.map(([x,y])=>[x/w,y/h]),rotation:Number(angle.value)});dialog.close();}
    finally{button.disabled=false;}
  });
  $('paper-photo-remove').onclick=()=>guard(()=>save(session(),null));
  $('paper-photo-dim').oninput=e=>{
    const target=session();dimDraft={...target,value:Number(e.target.value)/100};
    document.querySelector('[data-paper-background="'+CSS.escape(target.id)+'"]')?.setAttribute('opacity',1-dimDraft.value);
  };
  $('paper-photo-dim').onchange=()=>guard(async()=>{
    const target=dimDraft;if(!target)return;
    try{await save(target,{...target.original,dim:target.value});}
    finally{if(dimDraft===target){dimDraft=null;renderPaperBackground(selectedArea());}}
  });
}
