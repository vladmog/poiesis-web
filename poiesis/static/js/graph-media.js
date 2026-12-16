import {button,node} from './parameter-data.js';

export function mediaNumber(n,def,key,port,wired,save){
  if(wired || typeof def.defaults[key]!=='number' || !(n.kind.startsWith('photo_') || n.kind.startsWith('fx_')))return;
  const row=node('span'),field=node('input');
  row.className='vg-media-number';
  field.type='number';field.step='any';field.value=n.settings[key] ?? def.defaults[key];
  field.setAttribute('aria-label',def.labels[key] || key);
  field.onchange=()=>{
    if(!Number.isFinite(field.valueAsNumber)){field.value=n.settings[key] ?? def.defaults[key];return;}
    n.settings[key]=field.valueAsNumber;
    if(n.kind==='fx_grid' && (key==='rows' || key==='cols'))n.settings.order=[];
    save();
  };
  row.append(port,field);return row;
}

export function mediaOptions(card,n,save){
  if(n.kind.startsWith('photo_') && n.kind!=='photo_sample'){
    const polarity=node('select');
    polarity.setAttribute('aria-label','Ink and paper');
    polarity.add(new Option('Dark on light','dark_on_light'));
    polarity.add(new Option('Light on dark','light_on_dark'));
    polarity.value=n.settings.polarity ?? 'dark_on_light';
    polarity.onchange=()=>{n.settings.polarity=polarity.value;save();};
    card.append(polarity);
  }
  if(n.kind==='fx_warp'){
    const axis=node('select');axis.setAttribute('aria-label','Warp direction');
    for(const value of ['x','y'])axis.add(new Option('Along '+value.toUpperCase(),value));
    axis.value=n.settings.axis || 'y';
    axis.onchange=()=>{n.settings.axis=axis.value;save();};card.append(axis);
  }
  if(n.kind==='fx_grid'){
    const label=node('label','Cell order'),order=node('input');
    order.value=(n.settings.order || []).join(', ');order.placeholder='Automatic';
    order.onchange=()=>{
      const text=order.value.trim();const cells=text?text.split(/[,\s]+/).map(Number):[];
      if(!cells.every(Number.isInteger)){
        order.setCustomValidity('Use whole cell numbers starting at 0');order.reportValidity();return;
      }
      n.settings.order=cells;save();
    };
    order.oninput=()=>order.setCustomValidity('');
    label.append(order);
    const details=node('details');details.append(node('summary','Cell order'),label);
    card.append(button('Shuffle',()=>{n.settings.seed=1+Math.floor(Math.random()*65535);n.settings.order=[];save();}),details);
  }
}
