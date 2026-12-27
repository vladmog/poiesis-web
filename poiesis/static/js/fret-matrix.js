// The numeric fields remain the canonical generator inputs for undo and project transfer.
const notes='C Db D Eb E F Gb G Ab A Bb B'.split(' ');
const intervals='1 b2 2 b3 3 4 b5 5 b6 6 b7 7'.split(' ');
const colors='#FF0000 #AA7733 #EEBB00 #007744 #44CC66 #2299DD #EE7700 #0055BB #6644AA #BB77FF #AA2255 #FF66AA'.split(' ');
function button(title, action){
  const b=document.createElement('button');
  b.type='button'; b.textContent=title; b.onclick=action;
  return b;
}
function pitches(value,count){
  const rows=value.trim().split(/[, ]+/).filter(Boolean).map(name=>
    (notes.indexOf(name[0].toUpperCase())+(name[1]==='#'?1:name[1]==='b'?-1:0)+12)%12);
  while(rows.length<count)rows.push(rows.length?(rows.at(-1)+5)%12:4);
  return rows.slice(0,count);
}

export function matrixForm(form,preview,commit){
  // Guard against a project-local generator shadowing the library name.
  const input=k=>form.querySelector('[data-role=value][data-key="'+k+'"]');
  if(!['rows','tuning','first_fret','last_fret','root','markers','positions','labels','grid','colors'].every(input))return;
  const field=k=>form.querySelector('[data-parameter-field="'+k+'"]');
  const first=input('first_fret'),last=input('last_fret');
  for(const key of ['first_fret','last_fret','positions','tuning'])field(key).style.display='none';
  const controls=document.createElement('section');
  controls.className='matrix-controls';
  controls.innerHTML=`
    <div class="matrix-summary"><span>Tuning · low to high</span><button type="button">All fourths</button></div>
    <div class="matrix-tuning"></div>
    <div class="matrix-summary"><strong></strong><select aria-label="Fret ruler extent">
      <option value="24">0–24</option><option value="36">0–36</option><option value="48">0–48</option><option value="96">0–96</option></select></div>
    <div class="matrix-track"><div class="matrix-band" tabindex="0" role="slider" aria-label="Move fret window"></div>
    <div class="matrix-end" tabindex="0" role="slider" aria-label="First fret"></div>
    <div class="matrix-end" tabindex="0" role="slider" aria-label="Last fret"></div></div>
    <div class="matrix-ticks"></div>`;
  field('rows').after(controls);
  const ruler=controls.querySelector('select'), track=controls.querySelector('.matrix-track');
  const [band,left,right]=track.children;
  const tuning=controls.querySelector('.matrix-tuning');
  const edit=button('Edit markers',openEditor);
  field('markers').after(edit);
  let drag=null;
  function paint(){
    const a=+first.value,b=+last.value;
    if(b>+ruler.value)ruler.value=[24,36,48,96].find(v=>v>=b);
    const span=+ruler.value+1;
    band.style.left=left.style.left=100*a/span+'%';
    right.style.left=100*(b+1)/span+'%';
    band.style.width=100*(b-a+1)/span+'%';
    controls.querySelector('strong').textContent='Frets '+a+'–'+b+' · '+(b-a+1)+' columns';
    for(const [handle,min,max,value] of [[left,0,b,a],[right,a,span-1,b],[band,0,span-1-b+a,a]]){
      for(const [k,v] of Object.entries({min,max,now:value}))handle.setAttribute('aria-value'+k,v);
    }
    const ticks=controls.querySelector('.matrix-ticks');
    ticks.replaceChildren(...Array.from({length:7},(_,i)=>{
      const tick=document.createElement('span');tick.textContent=i*(span-1)/6;return tick;
    }));
  }
  function move(el,a,b,delta){
    const end=+ruler.value;
    if(el===left)a=Math.max(0,Math.min(b,a+delta));
    else if(el===right)b=Math.max(a,Math.min(end,b+delta));
    else {delta=Math.max(-a,Math.min(end-b,delta));a+=delta;b+=delta;}
    first.value=a;last.value=b;paint();
  }
  ruler.onchange=paint;
  for(const el of [band,left,right]){
    el.onkeydown=e=>{
      if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
      e.preventDefault();move(el,+first.value,+last.value,e.key==='ArrowLeft'?-1:1);commit();
    };
    el.onpointerdown=e=>{
      if(drag)return;
      el.setPointerCapture(e.pointerId);
      drag={id:e.pointerId,x:e.clientX,a:+first.value,b:+last.value};
    };
    el.onpointermove=e=>{
      if(e.pointerId!==drag?.id)return;
      const delta=Math.round((e.clientX-drag.x)*(+ruler.value+1)/track.clientWidth);
      if(delta===drag.delta)return;
      drag.delta=delta;move(el,drag.a,drag.b,delta);preview();
    };
    el.onpointerup=el.onpointercancel=el.onlostpointercapture=e=>{
      if(e.pointerId!==drag?.id)return;
      if(e.type!=='pointerup')move(el,drag.a,drag.b,0);
      drag=null;commit();
    };
  }
  function strings(){
    const rows=pitches(input('tuning').value,Math.min(48,+input('rows').value));
    if(tuning.dataset.pitches===rows.join())return;
    tuning.dataset.pitches=rows.join();
    tuning.replaceChildren(...rows.map((n,i)=>{
      const select=document.createElement('select');
      select.setAttribute('aria-label','Row '+(i+1)+' open note');
      for(const name of notes)select.add(new Option(name,name));
      select.value=notes[n];
      select.onchange=()=>{
        input('tuning').value=Array.from(tuning.children,s=>s.value).join(' ');
        commit();
      };
      return select;
    }));
  }
  controls.querySelector('button').onclick=()=>{
    input('tuning').value=tuning.firstChild?.value || 'E'; strings();commit();
  };
  form.addEventListener('input',e=>{if(e.target.dataset.key==='rows')strings()});
  function refresh(){
    if(!drag)paint();
    strings();
    edit.textContent='Edit markers · '+(input('positions').value.match(/\S+/g)||[]).length+' kept';
  }
  // Nothing selected can still draw the bare grid. A completely empty
  // program cannot be placed, so keep the grid available in that case.
  form.addEventListener('change',()=>{
    const any=input('markers').value==='all' || (input('markers').value==='selected' &&
      input('positions').value.split(' ').some(key=>{
        const [row,fret]=key.split(':').map(Number);
        return row<+input('rows').value && fret>=+first.value && fret<=+last.value;
      }));
    if(!any)input('grid').checked=true;
  },true);
  form.refreshMatrix=refresh;
  form.matrixDragging=()=>!!drag;
  refresh();

  function openEditor(){
    const dialog=document.createElement('dialog');
    dialog.className='matrix-editor';
    const saved=new Set(input('positions').value.split(' ').filter(Boolean));
    const root=notes.indexOf(input('root').value);
    const rows=pitches(input('tuning').value,Math.min(48,+input('rows').value));
    const grid=document.createElement('div');
    grid.className='matrix-cells';
    const frets=Array.from({length:+last.value-first.value+1},(_,i)=>+first.value+i);
    grid.style.gridTemplateColumns='34px repeat('+frets.length+', minmax(42px,1fr))';
    const label=value=>{const l=document.createElement('span');l.textContent=value;grid.append(l);};
    label('');frets.forEach(label);
    const cells=new Map();
    for(let row=rows.length-1;row>=0;row--){
      label(notes[rows[row]]);
      for(const fret of frets){
        const key=row+':'+fret,n=(rows[row]+fret)%12,i=(n-root+12)%12;
        const cell=button(input('labels').value==='notes'?notes[n]:intervals[i],()=>{
          if(saved.has(key))saved.delete(key);else saved.add(key);
          show();
        });
        cell.setAttribute('aria-label','Row '+(row+1)+', fret '+fret+', '+notes[n]);
        if(input('colors').checked)cell.style.setProperty('--marker',colors[i]);
        cells.set(key,cell);grid.append(cell);
      }
    }
    const done=button('Done',()=>{
      input('positions').value=[...saved].join(' ');
      input('markers').value=saved.size?'selected':'none';
      dialog.close();refresh();commit();
    });
    function show(){
      cells.forEach((b,key)=>b.setAttribute('aria-pressed',String(saved.has(key))));
      done.textContent='Keep '+saved.size;
      done.disabled=!input('grid').checked && ![...cells.keys()].some(k=>saved.has(k));
    }
    dialog.innerHTML='<h3>Edit markers</h3><p>Tap circles to keep them. Faint circles are hidden on the drawing.</p>';
    const bar=document.createElement('div');bar.className='matrix-summary';
    bar.append(button('Select all shown',()=>{cells.forEach((_,k)=>saved.add(k));show()}),
      button('Clear all',()=>{saved.clear();show()}),button('Cancel',()=>dialog.close()),done);
    dialog.append(grid,bar);document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();show();dialog.showModal();
  }
}
