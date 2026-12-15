// Face coordinates and signed seams come from the same flat pattern as the plot.
const dot=(a,b)=>a.reduce((sum,x,i)=>sum+x*b[i],0);
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit=a=>a.map(x=>x/Math.hypot(...a));
const mean=points=>points.reduce((sum,p)=>sum.map((x,i)=>x+p[i]/points.length),[0,0,0]);
const ns='http://www.w3.org/2000/svg';

export function foldingModel(faces) {
  const vertices=faces.map(f=>f.points.map(([x,y])=>[x,y,0]));
  const flat=vertices.flat(), span=Math.max(...flat.map(p=>p[0]))-Math.min(...flat.map(p=>p[0]));
  const hinges=faces.map(()=>[]), seen=new Map();
  faces.forEach(({seams},f)=>seams.forEach((signed,i)=>{
    const seam=Math.abs(signed), other=seen.get(seam);
    seen.set(seam,{f,i});
    if(!other)return;
    const points=vertices[f], prior=vertices[other.f];
    const a=points[i], b=points[(i+1)%points.length];
    if(Math.hypot(...sub(a,prior[(other.i+1)%prior.length]))>span*1e-6 ||
       Math.hypot(...sub(b,prior[other.i]))>span*1e-6)return; // Cut seam.
    hinges[f].push({child:other.f,a,b});
    hinges[other.f].push({child:f,a:b,b:a});
  }));
  const visited=new Set(), branches=[];
  function visit(face,chain){
    visited.add(face); branches[face]=chain;
    for(const hinge of hinges[face]){
      if(!visited.has(hinge.child))visit(hinge.child,[{a:hinge.a,axis:unit(sub(hinge.b,hinge.a))},...chain]);
    }
  }
  faces.forEach((_,i)=>{if(!visited.has(i))visit(i,[]);});
  const angle={3:Math.acos(1/3),4:Math.PI/2,5:Math.acos(1/Math.sqrt(5))}[vertices[0].length];
  return fraction=>{
    const c=Math.cos(-angle*fraction),s=Math.sin(-angle*fraction);
    return vertices.map((face,i)=>face.map(p=>branches[i].reduce((point,{a,axis})=>{
      const v=sub(point,a), n=cross(axis,v), k=dot(axis,v)*(1-c);
      return a.map((x,j)=>x+v[j]*c+n[j]*s+axis[j]*k);
    },p)));
  };
}

let patterns;
export function presetPatterns(){
  return patterns ||= fetch('/static/folding-nets.json').then(async r=>{
    if(!r.ok)throw Error('Could not load folding patterns.');
    return r.json();
  }).catch(e=>{patterns=null;throw e;});
}

export function savedFaces(manifest){
  return manifest.areas.filter(a=>a.seams?.length && a.outline_uv?.length).map(a=>({
    seams:a.seams,points:a.outline_uv.map(([u,v])=>[0,1].map(i=>
      a.quad[0][i]*(1-u)*(1-v)+a.quad[1][i]*u*(1-v)+a.quad[2][i]*u*v+a.quad[3][i]*(1-u)*v))
  }));
}

function drawing(svg,faces){
  const model=foldingModel(faces);
  const shapes=faces.map(()=>document.createElementNS(ns,'polygon'));
  return (t,reduced)=>{
    const phase=(t*1.1)%12;
    let f=reduced ? 1 : 1-Math.max(0,Math.min(1,phase<6 ? (phase-.8)/4.2 : (11.2-phase)/4.2));
    f=f*f*(3-2*f);
    const mesh=model(f), pts=mesh.flat(), center=mean(pts);
    const radius=Math.max(...pts.map(p=>Math.hypot(...sub(p,center))));
    const angle=.85+t*.15, elevation=.56;
    const eye=[Math.cos(angle)*Math.cos(elevation),Math.sin(angle)*Math.cos(elevation),Math.sin(elevation)];
    const right=unit(cross([0,0,1],eye)), up=cross(eye,right);
    const ordered=mesh.map((face,i)=>{
      const depth=dot(sub(mean(face),center),eye);
      const normal=unit(cross(sub(face[1],face[0]),sub(face[2],face[0])));
      const light=Math.abs(dot(normal,[.27,-.45,.85]));
      shapes[i].style.fill='color-mix(in srgb,var(--fg) '+Math.round(12+light*44)+'%,var(--stage))';
      shapes[i].setAttribute('points',face.map(p=>{
        const v=sub(p,center), scale=63/(radius-dot(v,eye)*.23);
        return [(98+dot(v,right)*scale).toFixed(2),(70-dot(v,up)*scale).toFixed(2)].join(',');
      }).join(' '));
      return {depth,node:shapes[i]};
    }).sort((a,b)=>a.depth-b.depth);
    ordered.forEach(({node},i)=>{if(svg.children[i]!==node)svg.insertBefore(node,svg.children[i]||null);});
  };
}

// A single clock drives all visible cards and stops when the sheet closes.
export function animateCards(cards){
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const visible=new Set(cards.keys()), render=new Map([...cards].map(([svg,faces])=>[svg,drawing(svg,faces)]));
  let frame=0,last=-Infinity,elapsed=0,start=null;
  function draw(now){
    frame=0;
    if(document.hidden || !visible.size){start=null;return;}
    if(start===null)start=now;
    if(now-last>=32 || reduced.matches){
      elapsed+=(now-start)/1000;start=now;last=now;
      for(const svg of visible)render.get(svg)(elapsed,reduced.matches);
    }
    if(!reduced.matches)frame=requestAnimationFrame(draw);
  }
  function resume(){cancelAnimationFrame(frame);start=null;last=-Infinity;frame=requestAnimationFrame(draw);}
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries){if(e.isIntersecting)visible.add(e.target);else visible.delete(e.target);}
    resume();
  });
  for(const svg of visible)observer.observe(svg);
  reduced.addEventListener('change',resume);document.addEventListener('visibilitychange',resume);resume();
  return ()=>{cancelAnimationFrame(frame);observer.disconnect();reduced.removeEventListener('change',resume);document.removeEventListener('visibilitychange',resume);};
}
export function card(entry,faces,choose){
  const button=document.createElement('button');button.type='button';button.className='net-card';
  const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 196 140');svg.setAttribute('aria-hidden','true');
  const name=document.createElement('strong');name.textContent=entry.name;
  const count=document.createElement('span');count.textContent=faces.length+' faces';
  button.append(svg,name,count);button.onclick=choose;
  return {button,svg};
}
