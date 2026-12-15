// Resize calculations use drawing inches. The caller converts screen input
// through the stage transform, so camera rotation never changes saved geometry.
const MIN_SIZE = 0.05;
const MAX_SCALE = 100;
const EPSILON = 1e-10;
const finitePoint = p => Array.isArray(p) && p.length >= 2
  && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const validBox = b => Array.isArray(b) && b.length === 4
  && b.every(Number.isFinite) && b[2] >= b[0] && b[3] >= b[1]
  && Number.isFinite(b[2] - b[0]) && Number.isFinite(b[3] - b[1]);

export function bounds(points) {
  if (!Array.isArray(points) || !points.length || !points.every(finitePoint)) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
  }
  const box = [left, top, right, bottom];
  return validBox(box) ? box : null;
}

export function corners(box) {
  if (!validBox(box)) return [];
  const [left, top, right, bottom] = box;
  return [[left, top], [right, top], [right, bottom], [left, bottom]];
}

export function transformPoint(point, scale, anchor) {
  return point.map((value, axis) => anchor[axis] + (value - anchor[axis]) * scale[axis]);
}

const identity = anchor => ({scale: [1, 1], anchor: finitePoint(anchor) ? [...anchor] : [0, 0]});
const minimum = length => length > EPSILON ? Math.min(MAX_SCALE, MIN_SIZE / length) : 0;
const clamp = (value, lower) => Math.max(Math.max(EPSILON, lower),
  Math.min(MAX_SCALE, Number.isNaN(value) ? 1 : value));

function limited(box, scale, uniform) {
  const lengths = [box[2] - box[0], box[3] - box[1]];
  const floors = lengths.map(minimum);
  if (uniform) {
    const factor = clamp(scale[0], Math.max(...floors));
    return [factor, factor];
  }
  // A line has no second dimension to recover by scaling. Keep that axis
  // unchanged, and let the other axis resize normally.
  return scale.map((value, axis) => lengths[axis] > EPSILON
    ? clamp(value, floors[axis]) : 1);
}

/** Drag one bounding-box corner, keeping the opposite corner stationary. */
export function cornerResize(box, cornerIndex, point, uniform) {
  const frame = corners(box);
  if (!frame.length || !Number.isInteger(cornerIndex) || cornerIndex < 0 || cornerIndex > 3) return identity();
  const anchor = frame[(cornerIndex + 2) % 4];
  if (!finitePoint(point)) return identity(anchor);
  const diagonal = frame[cornerIndex].map((v, axis) => v - anchor[axis]);
  const moved = point.map((v, axis) => v - anchor[axis]);
  const length = Math.hypot(...diagonal);
  if (length <= EPSILON || !Number.isFinite(length) || !moved.every(Number.isFinite)) return identity(anchor);
  // Projection handles all four corners identically, including a drag that
  // moves only horizontally or vertically while proportions are locked.
  const factor = moved.reduce((sum, v, axis) => sum + (v / length) * (diagonal[axis] / length), 0);
  const scale = uniform ? [factor, factor]
    : diagonal.map((value, axis) => Math.abs(value) > EPSILON ? moved[axis] / value : 1);
  return {scale: limited(box, scale, uniform), anchor};
}

export function smallestContainer(points,areas){
  const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
  const diff=(a,b)=>[a[0]-b[0],a[1]-b[1]];
  let best=null,min=Infinity;
  for(const area of areas){
    const q=area.boundary || area.quad;
    if(!q || area.problem)continue;
    const signed=q.reduce((sum,p,i)=>sum+cross(p,q[(i+1)%q.length]),0);
    const size=Math.abs(signed);
    if(!size || size>min || (size===min && (area.depth || 0)<=(best?.depth || 0)))continue;
    if(points.every(p=>q.every((a,i)=>Math.sign(signed)*cross(diff(q[(i+1)%q.length],a),diff(p,a))>=-1e-9))){
      best=area;min=size;
    }
  }
  return best;
}
