// A single screen-space label also serves buttons created after the graph opens.
export function wireButtonHints(){
  const hint=document.createElement('div');
  hint.id='button-hint';hint.hidden=true;hint.setAttribute('aria-hidden','true');
  document.body.append(hint);
  let active=null,originalTitle='',keyboard=false;
  function hide(){
    if(active && originalTitle && active.getAttribute('title')==='')active.title=originalTitle;
    active=null;originalTitle='';hint.hidden=true;
  }
  function show(target){
    const button=target.closest?.('button');
    if(!button || !button.closest('#stage-col,#visual-graph') || button.disabled){hide();return;}
    if(button===active)return;
    hide();
    const name=button.title || button.getAttribute('aria-label') || button.textContent.trim();
    if(!name)return;
    active=button;originalTitle=button.title;
    if(originalTitle)button.title='';
    hint.textContent=name;hint.hidden=false;
    const rect=button.getBoundingClientRect(),w=hint.offsetWidth,h=hint.offsetHeight;
    hint.style.left=Math.max(4,Math.min(innerWidth-w-4,(rect.left+rect.right-w)/2))+'px';
    hint.style.top=(rect.top-h-6>=4?rect.top-h-6:Math.min(innerHeight-h-4,rect.bottom+6))+'px';
  }
  document.addEventListener('pointerover',e=>{if(e.pointerType!=='touch' && !e.buttons)show(e.target);});
  document.addEventListener('pointerout',e=>{if(active && !active.contains(e.relatedTarget))hide();});
  document.addEventListener('pointerdown',()=>{keyboard=false;hide();},true);
  document.addEventListener('keydown',e=>{keyboard=true;if(e.key==='Escape')hide();},true);
  document.addEventListener('focusin',e=>{if(keyboard)show(e.target);});
  document.addEventListener('focusout',hide);
  document.addEventListener('scroll',hide,true);
  window.addEventListener('resize',hide);
  window.addEventListener('blur',hide);
}
