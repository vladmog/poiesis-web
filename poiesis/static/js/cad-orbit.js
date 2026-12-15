// Camera axes in world coordinates. Keep this basis in step with cad_source.render.
const radians = degrees => degrees*Math.PI/180;
const degrees = radians => radians*180/Math.PI;
const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];

export function cameraBasis({azimuth,elevation,roll=0}) {
  const a=radians(azimuth), e=radians(elevation), r=radians(roll);
  const back=[Math.sin(a)*Math.cos(e),-Math.cos(a)*Math.cos(e),Math.sin(e)];
  const level=[Math.cos(a),Math.sin(a),0], vertical=cross(back,level);
  const right=level.map((v,i)=>v*Math.cos(r)+vertical[i]*Math.sin(r));
  return {right,up:cross(back,right),back};
}

// The sphere blends into a hyperbolic sheet toward its rim so a drag can
// continue smoothly over the edges of the viewport.
function trackball(rect,point) {
  const radius=Math.max(1,Math.min(rect.width,rect.height)/2);
  const x=(point.x-rect.left-rect.width/2)/radius;
  const y=(rect.top+rect.height/2-point.y)/radius;
  const d=x*x+y*y;
  const z=d<=.5 ? Math.sqrt(1-d) : .5/Math.sqrt(d);
  const norm=Math.hypot(x,y,z);
  return [x/norm,y/norm,z/norm];
}

export function startOrbit(rect,point,options) {
  return {rect,start:trackball(rect,point),basis:cameraBasis(options),azimuth:options.azimuth};
}

export function orbitTo(anchor,point) {
  // Use the press position and orientation for the whole drag, so retracing
  // a stroke restores the same pose regardless of event frequency.
  const end=trackball(anchor.rect,point);
  const xyz=cross(anchor.start,end), w=1+dot(anchor.start,end);
  const norm=Math.hypot(...xyz,w);
  const [x,y,z]=xyz.map(v=>v/norm), s=w/norm;
  const basis=anchor.basis;
  function world(a,b,c) {
    return basis.right.map((v,i)=>a*v+b*basis.up[i]+c*basis.back[i]);
  }
  // First and third rows of the quaternion rotation transform the original
  // camera axes into the new screen-right and screen-back vectors.
  const right=world(1-2*(y*y+z*z),2*(x*y-z*s),2*(x*z+y*s));
  const back=world(2*(x*z-y*s),2*(y*z+x*s),1-2*(x*x+y*y));
  const horizontal=Math.hypot(back[0],back[1]);
  const a=horizontal<1e-12 ? radians(anchor.azimuth) : Math.atan2(back[0],-back[1]);
  const level=[Math.cos(a),Math.sin(a),0], vertical=cross(back,level);
  return {
    azimuth:degrees(a), elevation:degrees(Math.atan2(back[2],horizontal)),
    roll:degrees(Math.atan2(dot(right,vertical),dot(right,level))),
  };
}
