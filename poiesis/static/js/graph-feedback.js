// Keep the failing input distinct from components waiting for its output.
export function graphIssues(graph, result, catalog) {
  const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
  const issues=new Map();
  for(const [id,error] of Object.entries(result.errors)){
    const n=nodes.get(id);
    if(!n)continue;
    const input=graph.wires.find(w=>w.target===id && error==='Connect a valid '+w.port+' input');
    if(input && result.errors[input.source]){
      issues.set(id,{blocked:true,text:'Waiting for '+catalog[nodes.get(input.source).kind].title+' on '+input.port+'.'});
      continue;
    }
    let text=error;
    if(n.kind==='slider' && error==='Slider value must be within its range'){
      const {value,min,max}=n.settings;
      text=min>max ? 'Minimum exceeds maximum. Edit Range.' :
        'Value '+value+' is outside '+min+' to '+max+'. Change Value or edit Range.';
    }
    if(n.kind==='copies' && error==='Use 0–256 copies within the drawing point limit'){
      const count=graph.wires.find(w=>w.target===id && w.port==='count');
      const value=count ? result.values[count.source]?.sample?.[0] : 2;
      if(count && count.outlet && count.outlet!=='result'){
        text='Use a whole Count from 0 to 256. For dense ink, reduce Count.';
      }else if(!Number.isInteger(value) || value<0 || value>256){
        text='Count is '+value+'. Use a whole number from 0 to 256.';
      }else{
        text=value+' copies exceed the drawing point limit. Reduce Count.';
      }
    }
    issues.set(id,{blocked:false,text});
  }
  return issues;
}

// Retain only outputs currently blocked by an error. A valid zero count, a
// removed component and an intentionally empty result must all clear the ink.
export function previewInk(graph, result, previous) {
  const blocked=new Set(graph.nodes.filter(n=>['output','placed_program'].includes(n.kind) && result.errors[n.id])
    .map(n=>'graph-output-'+n.id));
  const held=(previous || []).filter(piece=>blocked.has(piece.artwork));
  return {pieces:[...result.pieces,...held],held:held.length};
}
