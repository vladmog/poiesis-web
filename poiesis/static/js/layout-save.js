import {api,guard,promptBox,toast} from './api.js';
import {state} from './store.js';

export function focusedSelection(){
  const p=state.project;
  return {areas:state.focus==='area'?[p.selected_area]:[],artworks:state.focus==='art'?[p.selected_artwork]:[]};
}

export async function writeCollection(path,name,selection,key=null){
  const {revision}=await api(path+'/composition');
  return api(path+'/collections'+(key?'/'+key:''),key?'PUT':'POST',{name,...selection,base_revision:revision});
}

export function saveCollection(selection){
  const path='/api/projects/'+encodeURIComponent(state.project.slug);
  const {areas,artworks}=selection;
  if(!areas.length && !artworks.length)return;
  const item=areas.length+artworks.length===1 && (areas.length?state.areas:state.artworks).find(i=>i.id===(areas[0] || artworks[0]));
  return guard(async()=>{
    const name=await promptBox('Save collection',item?.name || 'Collection');
    if(!name)return;
    await writeCollection(path,name,selection);
    toast('Collection saved');
  });
}
