// Project the source image through the same four-corner mapping as the pen paths.
import {el} from './api.js';
import {map} from './canvas-tools.js';

let layer = null, source = null, geometry = '';
let margins = [];
const segment = (p, q) => Math.hypot(q[0]-p[0], q[1]-p[1]);
const points = quad => quad.map(p => p.join(',')).join(' ');

function buildFrame(quad, href) {
  layer = el('g', {'class':'photo-source-overlay', 'data-managed-layer':'', 'pointer-events':'none'});
  const defs = el('defs', {});
  source = el('image', {id:'photo-source-raster', href, preserveAspectRatio:'none'});
  defs.append(source);
  layer.append(defs);
  // Extend each edge in the frame's average horizontal/vertical direction.
  // This meets the warped mesh at its boundary without extrapolating a fold.
  const delta = (p,q) => p.map((n,i) => n-q[i]);
  const [tl,tr,br,bl] = quad;
  const horizontal = tr.map((n,i)=>(n-tl[i]+br[i]-bl[i])/2);
  const vertical = bl.map((n,i)=>(n-tl[i]+br[i]-tr[i])/2);
  margins = [];
  for (const row of [-1,0,1]) for (const col of [-1,0,1]) {
    if (!row && !col) continue;
    const u = Number(col===1), v = Number(row===1);
    const origin = map(quad,u,v);
    const right = col ? horizontal : row<0 ? delta(tr,tl) : delta(br,bl);
    const down = row ? vertical : col<0 ? delta(bl,tl) : delta(br,tr);
    const [x,y] = origin.map((n,i)=>n-u*right[i]-v*down[i]);
    const matrix = new DOMMatrix([...right,...down,x,y]);
    const id = 'photo-margin-'+row+'-'+col;
    const clip = el('clipPath',{id,clipPathUnits:'userSpaceOnUse'});
    const rect = el('rect',{});
    clip.append(rect); defs.append(clip);
    const face = el('g',{transform:matrix.toString(),'clip-path':`url(#${id})`,opacity:.26});
    face.append(el('use',{href:'#photo-source-raster'}));
    layer.append(face);
    margins.push({row,col,rect,inverse:matrix.inverse()});
  }
  const bend = segment(quad[0].map((x,i) => x+quad[2][i]-quad[1][i]), quad[3]);
  const grid = bend < .00001 ? 1 : 6;
  let index = 0;
  function tile(corners, origin, right, down, u, v) {
    const a = right[0]*grid, b = right[1]*grid, c = down[0]*grid, d = down[1]*grid;
    const x = origin[0]-a*u-c*v, y = origin[1]-b*u-d*v;
    const id = 'photo-source-clip-' + index++;
    const clip = el('clipPath', {id, clipPathUnits:'userSpaceOnUse'});
    clip.append(el('polygon', {points:points(corners)}));
    defs.append(clip);
    const face = el('g', {opacity:.42,'clip-path':`url(#${id})`});
    face.append(el('use', {href:'#photo-source-raster', transform:`matrix(${a} ${b} ${c} ${d} ${x} ${y})`}));
    layer.append(face);
  }
  for (let j=0; j<grid; j++) for (let i=0; i<grid; i++) {
    const u = i/grid, v = j/grid, w = (i+1)/grid, h = (j+1)/grid;
    const a = map(quad,u,v), b = map(quad,w,v), c = map(quad,w,h), d = map(quad,u,h);
    if (grid===1) tile([a,b,c,d],a,delta(b,a),delta(d,a),u,v);
    else {
      tile([a,b,c],a,delta(b,a),delta(c,b),u,v);
      tile([a,c,d],a,delta(c,d),delta(d,a),u,v);
    }
  }
  for (const [stroke,dash] of [['white','none'],['black','4 4']]) {
    layer.append(el('polygon',{points:points(quad),fill:'none',stroke,
      'stroke-dasharray':dash,'vector-effect':'non-scaling-stroke'}));
  }
}

export function photoMarginAt(point) {
  for (const {inverse,rect} of margins) {
    const p = new DOMPoint(...point).matrixTransform(inverse);
    if (rect.isPointInFill(p)) return inverse;
  }
  return null;
}

export function updatePhotoFrame(art, opts, slug) {
  if (!art) {margins=[]; geometry=''; layer=null; source=null; return;}
  const quad = art.frame_quad, asset = art.members[0].asset;
  const key = JSON.stringify([slug,art.id,quad,asset]);
  if (key !== geometry) {
    const query = new URLSearchParams({project:slug, source:asset});
    buildFrame(quad, `/api/artwork/${encodeURIComponent(art.id)}/photo/image?${query}`);
    geometry = key;
  }
  const {width_px:iw, height_px:ih} = art.members[0].detail;
  const fw = (segment(quad[0],quad[1])+segment(quad[2],quad[3]))/2;
  const fh = (segment(quad[1],quad[2])+segment(quad[3],quad[0]))/2;
  let w=1, h=1;
  if (opts.frame!=='stretch') {
    const s = (opts.frame==='fill' ? Math.max : Math.min)(fw/iw,fh/ih);
    w = iw*s/fw; h = ih*s/fh;
  }
  w *= opts.zoom; h *= opts.zoom;
  source.setAttribute('width',w); source.setAttribute('height',h);
  const x=(1-w)/2+opts.offset_x, y=(1-h)/2+opts.offset_y;
  source.setAttribute('x',x); source.setAttribute('y',y);
  function interval(side,start,end) {
    if (side<0) return [start,Math.min(0,end)];
    if (side>0) return [Math.max(1,start),end];
    return [Math.max(0,start),Math.min(1,end)];
  }
  for (const {col,row,rect} of margins) {
    const [left,right]=interval(col,x,x+w), [top,bottom]=interval(row,y,y+h);
    rect.setAttribute('x',left); rect.setAttribute('y',top);
    rect.setAttribute('width',Math.max(0,right-left));
    rect.setAttribute('height',Math.max(0,bottom-top));
  }
}

export function appendPhotoFrame(scene) {
  if (layer) scene.append(layer);
}
