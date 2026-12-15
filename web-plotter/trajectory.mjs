// All coordinates, distances and speeds are in mm, seconds and mm/s.
const distance=(a,b)=>Math.hypot(b[0]-a[0],b[1]-a[1]);

function followsChord(points,start,end){
  const [x,y]=points[start];
  const dx=points[end][0]-x, dy=points[end][1]-y;
  const length=Math.hypot(dx,dy);
  if(!length)return false;
  let last=0;
  for(let i=start+1;i<end;i++){
    const px=points[i][0]-x, py=points[i][1]-y;
    const along=(px*dx+py*dy)/length;
    if(along<last || along>length || Math.abs(px*dy-py*dx)>0.0125*length)return false;
    last=along;
  }
  return true;
}

// Combine oversampled runs only within one motor step of the chord. A
// reversal must retain its turning point even on an exactly straight line.
export function simplify(points){
  const result=[points[0]];
  for(let i=0;i<points.length-1;){
    let end=Math.min(points.length-1,i+128);
    while(end>i+1 && !followsChord(points,i,end))end=i+Math.floor((end-i)/2);
    if(distance(result.at(-1),points[end])>0)result.push(points[end]);
    i=end;
  }
  return result;
}

export function* trajectory(points,speed,accel,constant=false){
  if(points.length<2)return;
  const lengths=new Float64Array(points.length);
  const velocities=new Float64Array(points.length);
  for(let i=1;i<points.length;i++){
    lengths[i]=distance(points[i-1],points[i]);
    if(i===points.length-1)break;
    const [x,y]=points[i];
    const next=distance(points[i],points[i+1]);
    const dot=((x-points[i-1][0])*(points[i+1][0]-x)+(y-points[i-1][1])*(points[i+1][1]-y))/(lengths[i]*next);
    const halfCos=Math.sqrt(Math.min(1,Math.max(0,(1+dot)/2)));
    // Same junction deviation as Studio's high-resolution AxiDraw profile.
    const corner=halfCos===1?Infinity:Math.sqrt(accel*0.0508*halfCos/(1-halfCos));
    velocities[i]=Math.min(speed,corner,Math.sqrt(velocities[i-1]**2+2*accel*lengths[i]));
  }
  for(let i=points.length-2;i>0;i--){
    velocities[i]=Math.min(velocities[i],Math.sqrt(velocities[i+1]**2+2*accel*lengths[i+1]));
  }
  for(let i=1;i<points.length;i++){
    const length=lengths[i];
    const v0=constant?speed:velocities[i-1], v1=constant?speed:velocities[i];
    const peak=Math.min(speed,Math.sqrt(accel*length+(v0*v0+v1*v1)/2));
    const rise=(peak-v0)/accel, fall=(peak-v1)/accel;
    const risingDistance=rise*(peak+v0)/2, fallingDistance=fall*(peak+v1)/2;
    const cruise=Math.max(0,(length-risingDistance-fallingDistance)/peak);
    const total=rise+cruise+fall;
    const slices=Math.max(1,Math.ceil(total/0.025));
    for(let j=1;j<=slices;j++){
      const t=total*j/slices;
      const s=t<rise?v0*t+accel*t*t/2:t<=rise+cruise?risingDistance+peak*(t-rise):length-v1*(total-t)-accel*(total-t)**2/2;
      const fraction=Math.max(0,Math.min(1,s/length));
      const point=j===slices?points[i]:points[i-1].map((x,k)=>x+(points[i][k]-x)*fraction);
      yield {point,ms:Math.max(1,Math.ceil(total*1000/slices)),next:i};
    }
  }
}
