export const identityPose = {x:0,y:0,angle:0};
export function poseTransform(pose=identityPose) {
  return `translate(${pose.x} ${pose.y}) rotate(${pose.angle})`;
}
export function canvasMap(pose=identityPose) {
  const angle=pose.angle*Math.PI/180, c=Math.cos(angle), s=Math.sin(angle);
  return ([x,y])=>[pose.x+c*x-s*y,pose.y+s*x+c*y];
}

// Registration follows each paper edge clockwise, starting at its first corner.
// Choose the edge pointing closest to the plotter's positive X axis.
export function paperAlignmentDelta(quad, pose=identityPose) {
  const angle=pose.angle*Math.PI/180;
  const xAxis=[Math.cos(angle),Math.sin(angle)];
  let best=-Infinity, corner=quad[0];
  for (const [i,start] of quad.entries()) {
    const end=quad[(i+1)%quad.length];
    const dx=end[0]-start[0], dy=end[1]-start[1];
    const score=(dx*xAxis[0]+dy*xAxis[1])/Math.hypot(dx,dy);
    if (score>best+1e-12) {best=score;corner=start;}
  }
  return [pose.x-corner[0],pose.y-corner[1]];
}
