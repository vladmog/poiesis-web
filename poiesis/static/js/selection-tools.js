// Selection controls stay in screen pixels as either camera zooms.
export function selectionToolbarPosition(box, viewport, width, height){
  const left=Math.max(viewport.left,Math.min(viewport.right-width,(box.left+box.right-width)/2));
  const above=box.top-height-8;
  const top=Math.max(viewport.top,Math.min(viewport.bottom-height,above>=viewport.top?above:box.bottom+8));
  return {left,top};
}

export const moveArrows='M-9 0H9M0 -9V9M-9 0l3 -3m-3 3l3 3M9 0l-3 -3m3 3l-3 3M0 -9l-3 3m3 -3l3 3M0 9l-3 -3m3 3l3 -3';
