// Keep the number input as the source of truth, including for generated forms.
// Defer editing until release, when tap, horizontal scrub and scroll are distinct.
export function wireNumberGrips(root=document) {
  let drag=null, release=null;
  for(const type of ['mousedown','click']) root.addEventListener(type,ev=>{
    if((drag?.input===ev.target || release===ev.target) && ev.detail!==0){
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  },true);
  const publish=(input,type)=>input.dispatchEvent(new Event(type,{bubbles:true}));
  root.addEventListener('pointerdown',ev=>{
    release=null; // A new tap on the value must open the keyboard normally.
    const input=ev.target;
    if (drag || !ev.isPrimary || ev.button!==0 || !input.matches?.('input[type=number]:enabled:not([readonly])')) return;
    ev.preventDefault();
    input.setPointerCapture(ev.pointerId);
    drag={input,id:ev.pointerId,x:ev.clientX,y:ev.clientY,mode:'pending',value:input.value,base:input.valueAsNumber || 0};
  },true);
  function move(ev){
    if (!drag || drag.id!==ev.pointerId) return;
    const {input,x,base}=drag;
    if(drag.mode==='pending'){
      const dx=Math.abs(ev.clientX-x), dy=Math.abs(ev.clientY-drag.y);
      if(Math.max(dx,dy)<6)return;
      drag.mode=dx>=dy?'scrub':'scroll';
    }
    if(drag.mode!=='scrub')return;
    const step=input.step==='any' ? Math.max(.01,10**(Math.floor(Math.log10(Math.max(1,Math.abs(base))))-1)) : Number(input.step)||1;
    const delta=Math.trunc((ev.clientX-x)/4);
    const min=input.min===''?-Infinity:Number(input.min), max=input.max===''?Infinity:Number(input.max);
    const gridBase=Number.isFinite(min)?min:0;
    const next=delta===0 ? drag.value : String(Number(Math.min(max,Math.max(min,gridBase+(Math.round((base-gridBase)/step)+delta)*step)).toPrecision(12)));
    if(input.value!==next) input.value=next;
  }
  root.addEventListener('pointermove',move,true);
  function end(ev) {
    if(!drag || drag.id!==ev.pointerId) return;
    if(ev.type==='pointerup')move(ev);
    const {input,value,mode}=drag;
    drag=null;
    if(ev.type!=='pointerup'){ input.value=value; return; }
    if(mode==='pending'){
      input.focus({preventScroll:true});
      return;
    }
    ev.preventDefault();
    release=input;
    if(input.value!==value){publish(input,'input');publish(input,'change');}
  }
  for(const event of ['pointerup','pointercancel','lostpointercapture'])root.addEventListener(event,end,true);
}

export function centerPoint(pad,x,y){
  pad.style.setProperty('--pick-x',(100*x)+'%');
  pad.style.setProperty('--pick-y',(100*y)+'%');
}

export function wireCenterPad(pad,save,preview){
  let id=null;
  function point(ev){
    const r=pad.getBoundingClientRect(), clamp=v=>Math.max(0,Math.min(1,v));
    return [clamp((ev.clientX-r.left)/r.width),clamp((ev.clientY-r.top)/r.height)];
  }
  pad.onpointerdown=ev=>{
    if(id!==null || pad.disabled || ev.button!==0)return;
    ev.preventDefault();id=ev.pointerId;pad.setPointerCapture(id);
    update(ev);
  };
  function update(ev){const xy=point(ev);centerPoint(pad,...xy);preview?.(...xy);}
  pad.onpointermove=ev=>{if(ev.pointerId===id)update(ev);};
  pad.onpointerup=ev=>{
    if(ev.pointerId!==id)return;
    id=null;
    const xy=point(ev);
    centerPoint(pad,...xy);save(...xy);
  };
  pad.onlostpointercapture=()=>{if(id!==null){id=null;pad.dispatchEvent(new Event('pickcancel'));}};
}

// One pointer gesture owns the chosen point. Cancel if the editor or drawing changes.
export function wireCanvasPick(button,resolve){
  let active=null;
  function close(){
    active?.abort(); active=null;
    button.textContent='Pick on canvas';
    button.setAttribute('aria-pressed','false');
    document.body.classList.remove('picking-spiral-center');
  }
  button.onclick=()=>{
    if(active){close();return;}
    const select=resolve();
    if(!select)return;
    const canvas=document.getElementById('preview');
    active=new AbortController();
    const options={capture:true,signal:active.signal};
    button.textContent='Cancel picking';button.setAttribute('aria-pressed','true');
    document.body.classList.add('picking-spiral-center');
    let id=null;
    const consume=e=>{e.preventDefault();e.stopImmediatePropagation();};
    window.addEventListener('pointerdown',e=>{
      if(button.contains(e.target))return;
      if(!canvas.contains(e.target)){close();return;}
      consume(e);
      if(id!==null || e.button!==0)return;
      id=e.pointerId;canvas.setPointerCapture(id);
    },options);
    window.addEventListener('pointermove',e=>{if(e.pointerId===id)consume(e);},options);
    window.addEventListener('pointerup',e=>{
      if(e.pointerId!==id)return;
      consume(e);
      const tail=new AbortController();
      const once={capture:true,once:true,signal:tail.signal};
      window.addEventListener('click',event=>{if(canvas.contains(event.target))consume(event);tail.abort();},once);
      window.addEventListener('pointerdown',()=>tail.abort(),once);
      setTimeout(()=>tail.abort(),450);
      close();
      select(e.clientX,e.clientY);
    },options);
    window.addEventListener('pointercancel',close,options);
    window.addEventListener('keydown',e=>{if(e.key==='Escape')close();},options);
  };
}
