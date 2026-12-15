import {createFlutedGlass} from './fluted-glass.js';

// Project the original color photo into the artwork frame before ray sampling.
export async function previewGlassPhoto(target, quad, effect) {
  const member = target.item.members[0];
  const query = new URLSearchParams({project:target.slug,source:member.asset});
  const image = new Image();
  image.src = '/api/artwork/'+encodeURIComponent(target.item.id)+'/photo/image?'+query;
  const dialog = document.createElement('dialog');
  dialog.className='glass-preview';
  dialog.setAttribute('aria-label','Source photo through fluted glass');
  const title=document.createElement('strong'), close=document.createElement('button');
  title.textContent='Source photo through fluted glass';
  close.textContent='Close';
  close.onclick=()=>dialog.close();
  dialog.append(title,close);
  document.body.append(dialog);
  let renderer;
  dialog.onclose=()=>{ renderer?.dispose(); dialog.remove(); };
  dialog.showModal();
  try {
    await image.decode();
    if (!dialog.open) return;
    const edge=(a,b)=>Math.hypot(quad[a][0]-quad[b][0],quad[a][1]-quad[b][1]);
    const fw=(edge(0,1)+edge(2,3))/2, fh=(edge(1,2)+edge(3,0))/2;
    const source=document.createElement('canvas'), output=document.createElement('canvas');
    const scale=Math.min(1400/fw,1000/fh);
    output.width=source.width=Math.max(1,Math.round(fw*scale));
    output.height=source.height=Math.max(1,Math.round(fh*scale));
    const opts=member.photo_options || {};
    let w=source.width,h=source.height;
    if (opts.frame!=='stretch') {
      const fit=(opts.frame==='fill'?Math.max:Math.min)(w/image.width,h/image.height);
      w=image.width*fit; h=image.height*fit;
    }
    w*=opts.zoom??1; h*=opts.zoom??1;
    source.getContext('2d').drawImage(image,(source.width-w)/2+(opts.offset_x||0)*source.width,
      (source.height-h)/2+(opts.offset_y||0)*source.height,w,h);
    dialog.append(output);
    renderer=createFlutedGlass(output);
    renderer.draw(source,{...effect,widthMM:fw*25.4,heightMM:fh*25.4});
  } catch(error) {
    if (dialog.open) {dialog.close(); throw error;}
  }
}
