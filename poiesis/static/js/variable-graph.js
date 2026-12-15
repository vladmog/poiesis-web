import {$,api,guard} from './api.js';
import {state} from './store.js';
import {linkFields} from './link-fields.js';
import * as stage from './stage.js';
import {button,node,sameRef,refOf,scopeName,editParameters} from './parameter-data.js';

let preferred=false,selected=null,drawing=null,connecting=false,proposal=null,loading=0,version='',lastData=null;
const active=()=>$('parameter-graph').open && !!document.body.dataset.variables && !$('variable-manager').hidden;
const defs=()=>state.project?.variables?.definitions || [];
const bindings=()=>state.project?.variables?.bindings || [];
const key=d=>JSON.stringify([d.scope ?? null,d.name]);
function visible(d,art){
  if(!d.scope)return true;
  for(let id=art.area;id;id=state.areas.find(a=>a.id===id)?.parent)if(id===d.scope)return true;
  return false;
}
function optionsFor(d,a){return visible(d,a)?linkFields(a).filter(f=>f.type===d.type):[];}
function clearMarks(){
  if(!document.body.dataset.variableGraph)return;
  delete document.body.dataset.variableGraph;state.graphIds=null;stage.render();
}
function paint(ids){
  document.body.dataset.variableGraph='true';state.graphIds=new Set(ids);stage.render();
}
function draw(){
  if(!active()){clearMarks();return;}
  const host=$('graph-body');host.replaceChildren();
  const proposalKey=proposal && key(proposal);
  const choices=defs().map(d=>({key:key(d),label:scopeName(d)+' · '+d.name}));
  if(proposal)choices.unshift({key:'script',label:'Python · '+proposal.name});
  if(!choices.some(i=>i.key===selected))selected=choices[0]?.key;
  if(!selected){
    host.append(node('p','Create a variable below or add a Parameter group from Plus.'));paint([]);return;
  }
  const select=node('select');select.setAttribute('aria-label','Graph input');
  select.replaceChildren(...choices.map(i=>new Option(i.label,i.key)));select.value=selected;
  select.onchange=()=>{preferred=true;selected=select.value;drawing=null;connecting=false;draw();};
  host.append(select);
  const imported=selected==='script',d=imported?proposal:defs().find(d=>key(d)===selected);
  const links=imported?proposal.drawings.map(artwork=>({artwork,field:'text'})):bindings().filter(b=>sameRef(b,d));
  const graph=node('div');graph.className='pg-graph';
  const source=button(d.name,()=>{drawing=null;connecting=false;draw();});source.className='pg-source';
  source.append(node('small',String(d.python ?? d.value)));source.setAttribute('aria-pressed',String(!drawing));
  const outputs=node('div');outputs.className='pg-outputs';graph.append(source,outputs);host.append(graph);
  for(const b of links){
    const a=state.artworks.find(a=>a.id===b.artwork),f=linkFields(a).find(f=>f.field===b.field);
    const row=node('div');row.className='pg-edge';
    const dest=button(a?.name || b.artwork,()=>{drawing=b.artwork;connecting=false;draw();});
    dest.append(node('small',f?.title || b.field));dest.setAttribute('aria-pressed',String(drawing===b.artwork));row.append(dest);
    if(!imported){
      const cut=button('Disconnect',()=>guard(async()=>{
        await editParameters(m=>{m.bindings=m.bindings.filter(v=>!(sameRef(v,d) && v.artwork===b.artwork && v.field===b.field));});draw();
      }));
      cut.setAttribute('aria-label','Disconnect '+(a?.name || b.artwork)+' '+(f?.title || b.field));row.append(cut);
      if(b.python)row.append(node('code',b.python));
    }
    outputs.append(row);
  }
  if(!links.length)outputs.append(node('span','No connections'));
  if(imported){
    host.append(button('Make '+d.name+' a graph input',()=>guard(async()=>{
      const p=proposal;
      await editParameters(async(m,snap)=>{
        const response=await api('/api/projects/'+encodeURIComponent(snap.project.slug)+'/script/wording-graph');
        if(!response.proposal || response.revision!==snap.revision || JSON.stringify(response.proposal)!==JSON.stringify(p))
          throw Error('The script or variables changed. Reopen the graph.');
        Object.assign(m,p.variables);return {project_script:p.project_script};
      });
      selected=proposalKey;proposal=null;drawing=null;draw();
    })));
  }else{
    host.append(button(connecting?'Cancel connection':'Use on…',()=>{connecting=!connecting;drawing=null;draw();}));
    if(connecting){
      const arts=state.artworks.filter(a=>optionsFor(d,a).length);
      const pick=node('select');pick.setAttribute('aria-label','Target element');
      pick.add(new Option('Tap a canvas label or choose an element…',''));
      for(const a of arts)pick.add(new Option(a.name,a.id));
      pick.value=drawing || '';pick.onchange=()=>{drawing=pick.value;draw();};host.append(pick);
      const art=arts.find(a=>a.id===drawing);
      if(art)for(const f of optionsFor(d,art)){
        const old=bindings().find(b=>b.artwork===art.id && b.field===f.field);
        const field=button(f.title,()=>guard(async()=>{
          await editParameters(m=>{
            if(m.bindings.some(b=>b.artwork===art.id && b.field===f.field))throw Error('This field is already connected.');
            m.bindings.push({...refOf(d),artwork:art.id,field:f.field});
          });connecting=false;draw();
        }));
        const scripted=state.project.project_script?.enabled && state.plan?.script_trace?.[art.id]?.[f.field];
        field.disabled=!!old || !!scripted;
        if(scripted)field.textContent=f.title+' · Python line '+scripted.line;
        host.append(field);
      }
    }
  }
  paint(drawing?[drawing]:links.map(b=>b.artwork));
}
export function pickGraphDrawing(id){
  if(!active())return false;
  const art=state.artworks.find(a=>a.id===id);
  if(!art)return true;
  if(connecting){drawing=id;draw();return true;}
  const edges=bindings().filter(b=>b.artwork===id);
  if(!edges.some(b=>key(b)===selected) && !(selected==='script' && proposal?.drawings.includes(id))){
    if(edges.length)selected=key(edges[0]);
    else if(proposal?.drawings.includes(id))selected='script';
    else {drawing=null;draw();$('graph-body').append(node('p',art.name+' has no graph connections.'));return true;}
  }
  drawing=id;draw();return true;
}
export function syncGraph(){
  if(!active()){
    clearMarks();version='';loading++;proposal=null;lastData=null;return;
  }
  const v=state.documentVersion,stamp=[state.project.slug,v?.session,v?.revision,v?.composition].join('/');
  if(stamp!==version){
    version=stamp;const ticket=++loading;
    proposal=null;
    if(state.project.project_script?.enabled)guard(async()=>{
      const data=await api('/api/projects/'+encodeURIComponent(state.project.slug)+'/script/wording-graph');
      if(ticket!==loading || !active())return;
      proposal=data.proposal;
      if(proposal && !preferred)selected='script';
      draw();
    });
    lastData=null;
  }
  if(lastData!==state.project.variables){lastData=state.project.variables;draw();}
}
export function wireGraph(){
  $('parameter-graph').addEventListener('toggle',()=>{
    if(active()){preferred=false;selected=null;drawing=null;connecting=false;$('script-editor').open=false;}
    syncGraph();
  });
  $('script-editor').addEventListener('toggle',()=>{if($('script-editor').open)$('parameter-graph').open=false;});
  new MutationObserver(syncGraph).observe(document.body,{attributes:true,attributeFilter:['data-variables']});
}
