// A draft projection is saved to the project only after Add model.
import {$, upload} from './api.js';
import * as sheets from './sheets.js';

const format=new Intl.NumberFormat();
export function chooseModelDetail(file,query,sourceFaces,fromAdd) {
  const slider=$('cad-detail-limit'), confirm=$('cad-detail-confirm'), stats=$('cad-detail-stats');
  const view=$('cad-detail-view'), drawing=$('cad-detail-path');
  let timer, busy=false, closed=false, accepted=null;
  const controller=new AbortController();
  let zoom=1, cx=.5, cy=.5, drag=null;

  function showViewport() {
    const side=1/zoom, half=side/2;
    cx=Math.max(half,Math.min(1-half,cx));
    cy=Math.max(half,Math.min(1-half,cy));
    view.setAttribute('viewBox',[cx-half,cy-half,side,side].join(' '));
    view.dataset.zoomed=String(zoom>1);
    $('cad-detail-in').disabled=zoom>=8;
    $('cad-detail-out').disabled=zoom<=1;
  }
  $('cad-detail-in').onclick=()=>{zoom=Math.min(8,zoom*2);showViewport();};
  $('cad-detail-out').onclick=()=>{zoom=Math.max(1,zoom/2);showViewport();};
  view.onpointerdown=ev=>{
    if (!ev.isPrimary || ev.button!==0 || zoom===1) return;
    drag={id:ev.pointerId,x:ev.clientX,y:ev.clientY};
    view.setPointerCapture(ev.pointerId);
  };
  view.onpointermove=ev=>{
    if (drag?.id!==ev.pointerId) return;
    const scale=1/(Math.min(view.clientWidth,view.clientHeight)*zoom);
    cx-=(ev.clientX-drag.x)*scale;cy-=(ev.clientY-drag.y)*scale;
    drag.x=ev.clientX;drag.y=ev.clientY;
    showViewport();
  };
  view.onpointerup=view.onpointercancel=view.onlostpointercapture=()=>{drag=null;};

  async function preview() {
    if (busy || closed) return;
    busy=true;
    const target=slider.valueAsNumber;
    try {
      const candidate=await upload('/api/artwork/cad/import-preview'+query,file,{target_faces:target},controller.signal);
      if (closed || target!==slider.valueAsNumber) return;
      drawing.setAttribute('d',candidate.polylines.filter(line=>line.length)
        .map(line=>'M'+line.map(([x,y])=>x+' '+y).join('L')).join(''));
      stats.textContent=format.format(candidate.source_faces)+' → '+format.format(candidate.faces)+' triangles';
      confirm.disabled=false;
    } catch (err) {
      if (!closed && target===slider.valueAsNumber) stats.textContent=err.message;
    } finally {
      busy=false;
      if (!closed && target!==slider.valueAsNumber) {
        clearTimeout(timer);
        preview();
      }
    }
  }
  function requestPreview() {
    $('cad-detail-value').value=format.format(slider.valueAsNumber);
    stats.textContent='Simplifying '+format.format(sourceFaces)+' triangles…';
    confirm.disabled=true;
    clearTimeout(timer);
    timer=setTimeout(preview,180);
  }
  slider.value=4000;slider.oninput=requestPreview;
  drawing.removeAttribute('d');showViewport();
  return new Promise(resolve=>{
    confirm.onclick=()=>{accepted=slider.valueAsNumber;sheets.close();};
    sheets.open('sheet-cad-simplify',{returnToCurrent:fromAdd,onClose:()=>{
      closed=true;clearTimeout(timer);controller.abort();
      // Drop handlers that captured this potentially large File.
      slider.oninput=null;confirm.onclick=null;
      view.onpointerdown=view.onpointermove=view.onpointerup=view.onpointercancel=view.onlostpointercapture=null;
      $('cad-detail-in').onclick=$('cad-detail-out').onclick=null;
      resolve(accepted);
    }});
    requestPreview();
  });
}
