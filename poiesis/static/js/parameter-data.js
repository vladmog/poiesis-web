// Canvas controls and graph edges share the same scoped variables as the inspector.
import {api,toast} from './api.js';
import {state} from './store.js';

export const sameRef=(a,b)=>!!a && !!b && a.name===b.name && (a.scope ?? null)===(b.scope ?? null);
export const refOf=d=>({scope:d.scope ?? null,name:d.name});
export const scopeName=ref=>state.areas.find(a=>a.id===ref.scope)?.name || 'Project';
export const emptyModel=()=>({definitions:[],bindings:[],groups:[]});
export function node(tag,content){
  const el=document.createElement(tag);
  if(content!==undefined)el.textContent=content;
  return el;
}
export function button(label,action){
  const el=node('button',label);el.type='button';el.onclick=action;return el;
}

let queue=Promise.resolve(),refresh;
export function wireParameterData(onChanged){refresh=onChanged;}
// A group deletion must follow the value commit triggered by leaving its control.
export function queueParameterEdit(run){
  const pending=queue.then(run);
  queue=pending.catch(()=>{});
  return pending;
}
export function editParameters(edit,{onSaved,previewBindings=false}={}){
  const slug=state.project.slug,url='/api/projects/'+encodeURIComponent(slug)+'/composition';
  const run=async()=>{
    if(state.project?.slug!==slug)throw Error('Project changed.');
    const snap=await api(url);
    if(state.project?.slug!==slug)throw Error('Project changed.');
    const model={...emptyModel(),...snap.project.variables};
    const extra=await edit(model,snap);
    if(state.project?.slug!==slug)throw Error('Project changed.');
    await api(url+'/apply','POST',{variables:model,...extra,base_revision:snap.revision});
    onSaved?.();
    if(state.project?.slug===slug){
      try{await refresh({backgroundPlan:!!onSaved || previewBindings,previewBindings});}
      catch(error){
        if(!onSaved)throw error;
        toast('Group saved. Could not refresh the canvas: '+error.message,true);
        return;
      }
      document.dispatchEvent(new CustomEvent('poiesis:parameter-edit',{detail:slug}));
    }
  };
  return queueParameterEdit(run);
}
