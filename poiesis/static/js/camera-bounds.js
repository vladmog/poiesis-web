// Camera limits operate in CSS pixels, after scene rotation and letterboxing.
const EPSILON = 1e-7;
const finitePoint = p => Array.isArray(p) && p.length >= 2
  && Number.isFinite(p[0]) && Number.isFinite(p[1]);

function turn(a, b, c) {
  const cross = (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  if (Number.isFinite(cross)) return cross;
  // Extreme finite inputs must not turn overflow into an invalid hull.
  const s = Math.max(...a.map(Math.abs), ...b.map(Math.abs), ...c.map(Math.abs), 1);
  const [ax,ay] = a.map(v=>v/s), [bx,by] = b.map(v=>v/s), [cx,cy] = c.map(v=>v/s);
  return (bx-ax)*(cy-ay) - (by-ay)*(cx-ax);
}

function convexHull(points) {
  points.sort((a,b)=>a[0]-b[0] || a[1]-b[1]);
  const unique = points.filter((p,i)=>!i || p[0]!==points[i-1][0] || p[1]!==points[i-1][1]);
  if (unique.length <= 2) return unique;
  const half = list => {
    const out=[];
    for (const p of list) {
      while (out.length>=2 && turn(out[out.length-2],out[out.length-1],p)<=0) out.pop();
      out.push(p);
    }
    return out;
  };
  const lower=half(unique), upper=half([...unique].reverse());
  return lower.slice(0,-1).concat(upper.slice(0,-1));
}

function closestToOrigin(a, b) {
  // Normalize before projecting so finite coordinates cannot overflow the dot
  // product. Interpolate endpoints instead of forming a possibly huge delta.
  const s=Math.max(Math.abs(a[0]),Math.abs(a[1]),Math.abs(b[0]),Math.abs(b[1]),1);
  const ax=a[0]/s, ay=a[1]/s, dx=b[0]/s-ax, dy=b[1]/s-ay;
  const length2=dx*dx+dy*dy;
  const t=length2 ? Math.max(0,Math.min(1,-(ax*dx+ay*dy)/length2)) : 0;
  return [a[0]*(1-t)+b[0]*t,a[1]*(1-t)+b[1]*t];
}

/** Smallest drawing translation that keeps some paper inside the view.
    For each paper, inset the viewport by a small visible reserve. The allowed
    translations form the convex hull of (viewport corner - paper vertex).
    Project zero onto the nearest such hull only when no paper already reaches
    its inset viewport. Using actual polygons also handles skewed paper. */
export function panCorrection(viewport, polygons, keep=48) {
  if (!viewport || !Array.isArray(polygons) || !Number.isFinite(keep) || keep<0) return [0,0];
  const {left,top,right,bottom}=viewport;
  const width=right-left, height=bottom-top;
  if (![left,top,right,bottom,width,height].every(Number.isFinite) || width<=0 || height<=0) return [0,0];
  let best=null, distance=Infinity;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length || !polygon.every(finitePoint)) continue;
    const xs=polygon.map(p=>p[0]), ys=polygon.map(p=>p[1]);
    const spanX=Math.max(...xs)-Math.min(...xs), spanY=Math.max(...ys)-Math.min(...ys);
    if (!Number.isFinite(spanX) || !Number.isFinite(spanY)) continue;
    const x=Math.min(keep,spanX/2,width/2), y=Math.min(keep,spanY/2,height/2);
    const corners=[[left+x,top+y],[right-x,top+y],[right-x,bottom-y],[left+x,bottom-y]];
    const candidates=corners.flatMap(c=>polygon.map(p=>[c[0]-p[0],c[1]-p[1]]));
    if (!candidates.every(finitePoint)) continue;
    const hull=convexHull(candidates);
    if (hull.length>=3 && hull.every((a,i)=>turn(a,hull[(i+1)%hull.length],[0,0])>=0)) return [0,0];
    for (let i=0;i<hull.length;i++) {
      const point=closestToOrigin(hull[i],hull[(i+1)%hull.length]);
      const length=Math.hypot(...point);
      if (length<=EPSILON) return [0,0];
      if (length<distance) {best=point;distance=length;}
    }
  }
  return best ? best.map(v=>Math.abs(v)<=EPSILON?0:v) : [0,0];
}
