export const canvasControls=()=>document.querySelectorAll('#stage-bar .canvas-tool-group > button, #view-options > summary, #btn-canvas-add, #stage-bar .history-tools button, .canvas-bottom-actions > button, .plot-estimates, #view-angle');
export function controlCenters(controls){
  return new Map([...controls].filter(el=>el.getClientRects().length).map(el=>{
    const r=el.getBoundingClientRect();
    return [el,{x:r.left+r.width/2,y:r.top+r.height/2}];
  }));
}
export function moveControls(movingControls,start,end,t){
  // Flex layout and safe insets change at different widths. Keep each control
  // on the direct path between its two resting positions throughout the resize.
  for(const el of movingControls)el.style.translate='';
  const current=controlCenters(movingControls);
  for(const el of movingControls){
    const a=start.get(el),b=end.get(el),pos=current.get(el);
    if(!pos)continue;
    el.style.translate=(a.x+(b.x-a.x)*t-pos.x)+'px '+(a.y+(b.y-a.y)*t-pos.y)+'px';
  }
}
