// Selection geometry is in viewport CSS pixels. Convert edited coordinates
// back into paper inches only when the user finishes a gesture.
import {bounds,corners} from './resize-geometry.js';

function inside([x,y],polygon){
  let hit=false;
  for(let i=0,j=polygon.length-1;i<polygon.length;j=i++){
    const [a,b]=polygon[i],[c,d]=polygon[j];
    if((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a)hit=!hit;
  }
  return hit;
}
const around=(center,operation)=>new DOMMatrix().translate(...center)
  .multiply(operation).translate(-center[0],-center[1]);
const mapped=(matrix,p)=>{const q=new DOMPoint(...p).matrixTransform(matrix);return [q.x,q.y];};
const pathData=points=>points.map((p,i)=>(i?'L':'M')+p.join(' ')).join(' ');

export function freehandSelection(dialog,model){
  const overlay=dialog.querySelector('#freehand-selection'),actions=dialog.querySelector('#freehand-actions');
  const toolButtons=[...dialog.querySelectorAll('[data-sketch-tool]')];
  const lock=dialog.querySelector('#freehand-proportions');
  lock.onclick=()=>{
    if(!model.busy())lock.setAttribute('aria-pressed',String(lock.getAttribute('aria-pressed')!=='true'));
  };
  let tool='draw',selected=new Set(),gesture=null,box=null,ink=null,frame=0;
  function node(name,attrs){
    const n=document.createElementNS(overlay.namespaceURI,name);
    for(const [key,value] of Object.entries(attrs))n.setAttribute(key,value);
    overlay.append(n);return n;
  }
  function render(){
    cancelAnimationFrame(frame);frame=0;
    overlay.replaceChildren();box=null;ink=null;
    for(const b of toolButtons)b.setAttribute('aria-pressed',String(b.dataset.sketchTool===tool));
    actions.hidden=!selected.size;
    model.selectionChanged?.(selected.size);
    if(!selected.size)return;
    const lines=[...selected].map(line=>line.map(model.screen));
    const [l,t,r,b]=bounds(lines.flat());
    box=[l-8,t-8,r+8,b+8];
    ink=node('g',{});
    for(const line of lines)ink.append(node('path',{d:pathData(line)}));
    ink.append(node('rect',{x:box[0],y:box[1],width:r-l+16,height:b-t+16,class:'sketch-boundary'}));
    if(model.reviewing?.())return;
    for(const [x,y] of corners(box))ink.append(node('rect',{x:x-4,y:y-4,width:8,height:8,class:'sketch-handle'}));
    const cx=(l+r)/2;
    ink.append(node('path',{d:'M'+cx+' '+box[1]+'v-22'}));
    ink.append(node('circle',{cx,cy:box[1]-22,r:6,class:'sketch-handle'}));
  }
  function clear(){gesture=null;selected.clear();render();}
  function setTool(value){
    if(model.busy())return;
    tool=value;clear();
  }
  for(const b of toolButtons)b.onclick=()=>setTool(b.dataset.sketchTool);
  function rectangle(a,b){return corners([Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])]);}
  function down(id,p){
    if(tool==='draw')return false;
    let kind=tool,anchor=null;
    if(box && !model.reviewing?.()){
      const handles=corners(box);
      const index=handles.findIndex(h=>Math.hypot(h[0]-p[0],h[1]-p[1])<=10);
      const center=[(box[0]+box[2])/2,(box[1]+box[3])/2];
      if(Math.hypot(center[0]-p[0],box[1]-22-p[1])<=13){kind='rotate';anchor=center;}
      else if(index>=0){kind='resize';anchor=handles[(index+2)%4];}
      else if(inside(p,handles))kind='move';
    }
    if(kind===tool)clear();
    gesture={id,kind,start:p,last:p,anchor,points:[p],matrix:new DOMMatrix()};
    if(kind===tool)gesture.outline=node('path',{class:'sketch-boundary'});
    else model.repaint();
    return true;
  }
  function update(p){
    const g=gesture,a=g.anchor,s=g.start;
    g.last=p;
    if(g.outline){
      if(g.kind==='lasso')g.points.push(p);
      else g.points=rectangle(s,p);
    }else if(g.kind==='move')g.matrix=new DOMMatrix().translate(p[0]-s[0],p[1]-s[1]);
    else if(g.kind==='rotate'){
      const angle=Math.atan2(p[1]-a[1],p[0]-a[0])-Math.atan2(s[1]-a[1],s[0]-a[0]);
      g.matrix=around(a,new DOMMatrix().rotate(angle*180/Math.PI));
    }else if(lock.getAttribute('aria-pressed')==='true'){
      // Project the drag onto the starting diagonal, holding the opposite corner fixed.
      const dx=s[0]-a[0],dy=s[1]-a[1];
      const factor=Math.max(.01,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy || 1));
      g.matrix=around(a,new DOMMatrix().scale(factor));
    }else{
      const scale=i=>Math.abs(s[i]-a[i])<1?1:Math.max(.01,(p[i]-a[i])/(s[i]-a[i]));
      g.matrix=around(a,new DOMMatrix().scale(scale(0),scale(1)));
    }
    if(!frame)frame=requestAnimationFrame(()=>{
      frame=0;if(gesture!==g)return;
      if(g.outline)g.outline.setAttribute('d',pathData(g.points)+'Z');
      else ink?.setAttribute('transform',g.matrix.toString());
    });
  }
  function apply(matrix,duplicate=false){
    const strokes=model.lines(),next=new Set();
    const transformed=line=>{
      const result=line.map(p=>model.world(mapped(matrix,model.screen(p))));
      next.add(result);return result;
    };
    const result=duplicate?[...strokes,...strokes.filter(line=>selected.has(line)).map(transformed)]:
      strokes.map(line=>selected.has(line)?transformed(line):line);
    selected=next;model.replace(result);render();
  }
  function up(e,p){
    if(gesture?.id!==e.pointerId)return false;
    const g=gesture;
    if(e.type==='pointerup'){
      update(p);
      if(g.outline && g.points.length>=3){
        selected=new Set(model.lines().filter(line=>line.every(point=>inside(model.screen(point),g.points))));
      }else if(!g.outline && Math.hypot(p[0]-g.start[0],p[1]-g.start[1])>1)apply(g.matrix);
    }
    gesture=null;
    if(!g.outline)model.repaint();
    render();return true;
  }
  for(const button of actions.querySelectorAll('[data-sketch-action]'))button.onclick=()=>{
    if(!box || gesture || model.busy())return;
    const action=button.dataset.sketchAction;
    if(action==='delete'){
      const remaining=model.lines().filter(line=>!selected.has(line));selected.clear();model.replace(remaining);render();return;
    }
    if(action==='duplicate'){apply(new DOMMatrix().translate(12,12),true);return;}
    const center=[(box[0]+box[2])/2,(box[1]+box[3])/2];
    apply(around(center,new DOMMatrix().scale(action==='y'?-1:1,action==='x'?-1:1)));
  };
  return {down,up,render,clear,setTool,get selected(){return [...selected];},hideInk:line=>gesture && !gesture.outline && selected.has(line),reset(){tool='draw';lock.setAttribute('aria-pressed','true');clear();},get active(){return !!gesture;},
    move(id,p){if(gesture?.id!==id)return false;update(p);return true;}};
}
