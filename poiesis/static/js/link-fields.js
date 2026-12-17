// Semantic field keys are independent of inspector position or display text.
const defaults={size_in:.25,line_spacing:1.6,hatch_spacing_mm:.5,hatch_angle:0,spiral_center_x:.5,spiral_center_y:.5,
  smoothness:0,spacing_mm:3,contrast:1,zoom:1,density:1,spiral_amplitude:.7,waves_amplitude:.686,wavelength_mm:1};
const titles={text:'Text',size_in:'Text height (in)',line_spacing:'Line spacing',hatch_spacing_mm:'Hatch spacing (mm)',hatch_angle:'Hatch angle (°)',
  spiral_center_x:'Spiral center X',spiral_center_y:'Spiral center Y',density:'Density',contrast:'Contrast',zoom:'Photo zoom',
  smoothness:'Smoothness',spacing_mm:'Line spacing (mm)',wavelength_mm:'Wavelength (mm)',spiral_amplitude:'Wave amplitude',waves_amplitude:'Wave amplitude'};

export function linkFields(art){
  if(!art || art.merged)return [];
  const member=art.members[0];
  let keys,opts;
  if(art.kind==='text'){
    opts=member.text_options || {};keys=['text','size_in','line_spacing'];
    if(opts.font==='Helvetica')keys.push('hatch_spacing_mm',...(opts.hatch==='spiral'?['spiral_center_x','spiral_center_y']:['hatch_angle']));
  }else if(art.kind==='photo'){
    opts=member.photo_options || {};keys=['spacing_mm','contrast','zoom'];
    if(opts.style==='spiral')keys.push('spiral_center_x','spiral_center_y','spiral_amplitude','wavelength_mm');
    else keys.push('density',...(opts.style==='waves'?['waves_amplitude']:[]));
    if(opts.style==='scribble')keys.push('smoothness');
  }else return [];
  return keys.map(field=>{
    const styleField=art.kind==='photo' && ['density','spacing_mm'].includes(field);
    const semantic=[art.kind,styleField?opts.style:null,field].filter(Boolean).join('.');
    let value=field==='text'?member.text:opts[field] ?? defaults[field];
    if(field==='waves_amplitude' && opts[field]==null)value=.98*(opts.amplitude??.7);
    if(field==='spiral_amplitude' && opts[field]==null)value=opts.amplitude_mm!=null
      ? 2*opts.amplitude_mm/(opts.spacing_mm??defaults.spacing_mm) : .9*(opts.amplitude??.7);
    if(field==='wavelength_mm' && opts[field]==null)value=1/(opts.density??defaults.density);
    return {field,semantic,title:titles[field],type:field==='text'?'text':'number',value};
  });
}

export function sharedFields(arts){
  if(!arts.length)return [];
  const sets=arts.slice(1).map(a=>new Set(linkFields(a).map(f=>f.semantic)));
  return linkFields(arts[0]).filter(f=>sets.every(set=>set.has(f.semantic)));
}
