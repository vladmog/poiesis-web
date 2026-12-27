// The numeric fields remain the canonical generator inputs for undo and project transfer.
const notes='C Db D Eb E F Gb G Ab A Bb B'.split(' ');
const spellings='1/#7 b2/#1 2/bb3 b3/#2 3/b4 4/#3 b5/#4 5/bb6 b6/#5 6/bb7 b7/#6 7/b1'.split(' ').map(s=>s.split('/'));
const colors='#FF0000 #AA7733 #EEBB00 #007744 #44CC66 #2299DD #EE7700 #0055BB #6644AA #BB77FF #AA2255 #FF66AA'.split(' ');
function intervalNames(value){
  const intervals=spellings.map(([base])=>base);
  for(const token of value?.split(/\s+/)||[]){
    const i=spellings.findIndex(pair=>pair.includes(token));
    if(i>=0)intervals[i]=token;
  }
  return intervals;
}

export function matrixInkHint(art,color){
  if(art?.generator!=='fretboard_matrix'||art.members?.length!==1)return '';
  const i=colors.indexOf(color.toUpperCase());
  return i<0?'':intervalNames(art.members[0].gen_params?.spellings)[i];
}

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
  const connections=input('connections');
  if(connections)field('connections').style.display='none';
  const spelling=input('spellings');
  if(spelling)field('spellings').style.display='none';
  const uncolored=input('uncolored');
  if(uncolored)field('uncolored').style.display='none';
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
        if(row>=+input('rows').value)return false;
        if(!key.startsWith('+'))return fret>=+first.value && fret<=+last.value;
        const rows=pitches(input('tuning').value,+input('rows').value);
        return rows.some(n=>+first.value+((rows[row]+fret-n-first.value)%12+12)%12<=+last.value);
      }));
    if(!any)input('grid').checked=true;
  },true);
  form.refreshMatrix=refresh;
  form.matrixDragging=()=>!!drag;
  refresh();

  function openEditor(){
    const dialog=document.createElement('dialog');
    dialog.className='matrix-editor';
    const saved=new Set(), sources=new Set();
    const muted=new Set(uncolored?.value.match(/\S+/g)||[]);
    let coloring=false, markerEdits=false, spellingMode=false;
    const options=document.createElement('div');
    options.className='matrix-spellings';
    const intervals=intervalNames(spelling?.value);
    spellings.forEach((pair,i)=>{
      const label=document.createElement('label');
      label.textContent=pair[0];
      const select=document.createElement('select');
      select.setAttribute('aria-label','Spell '+pair[0]);
      for(const name of pair)select.add(new Option(name,name));
      select.value=intervals[i];
      select.onchange=()=>{intervals[i]=select.value;show()};
      label.append(select);options.append(label);
    });
    const originalMode=input('markers').value;
    function setColor(key,on){
      if(on)muted.delete(key);else muted.add(key);
    }
    function editColor(key,matching){
      const on=muted.has(key);
      if(matching){
        cells.forEach((cell,k)=>{
          if(!cell.disabled && pitch(k)===pitch(key))setColor(k,on);
        });
      }else setColor(key,on);
      show();
    }
    for(const token of input('positions').value.match(/\S+/g)||[]){
      if(token.startsWith('+'))sources.add(token.slice(1));
      saved.add(token.replace(/^\+/, ''));
    }
    const root=notes.indexOf(input('root').value);
    const rows=pitches(input('tuning').value,Math.min(48,+input('rows').value));
    const grid=document.createElement('div');
    grid.className='matrix-cells';
    const frets=Array.from({length:+last.value-first.value+1},(_,i)=>+first.value+i);
    grid.style.gridTemplateColumns='34px repeat('+frets.length+', minmax(42px,1fr))';
    const label=value=>{const l=document.createElement('span');l.textContent=value;grid.append(l);};
    label('');frets.forEach(label);
    const cells=new Map();
    function pitch(key){
      const [row,fret]=key.split(':').map(Number);
      return (rows[row]+fret)%12;
    }
    let linking=false, start=null;
    const links=(connections?.value.trim()||'').split(/\s+/).filter(Boolean).map(v=>v.split(':').map(Number));
    const repeats=document.createElement('input');
    repeats.type='checkbox';repeats.checked=!!input('repeat_connections')?.checked;
    const repeatLabel=document.createElement('label');
    repeatLabel.append(repeats,' Repeat by octave');
    const overlay=document.createElementNS('http://www.w3.org/2000/svg','svg');
    overlay.classList.add('matrix-links');
    overlay.setAttribute('aria-hidden','true');
    grid.append(overlay);
    const degree=k=>(pitch(k)-root+12)%12;
    function connect(k){
      if(!start){start=k;show();return}
      if(start!==k){
        const [r,f]=start.split(':').map(Number),[s,g]=k.split(':').map(Number);
        const a=degree(start),b=degree(k);
        const index=links.findIndex(([u,v,x,y,i,j])=>
          (i===a&&j===b&&x-u===s-r&&y-v===g-f&&(repeats.checked||u===r&&v===f))||
          (i===b&&j===a&&u-x===s-r&&v-y===g-f&&(repeats.checked||x===r&&y===f)));
        if(index<0)links.push([r,f,s,g,a,b]);
        else links.splice(index,1);
      }
      start=null;show();
    }
    function drawLinks(){
      overlay.replaceChildren();
      if(!linking||!dialog.open)return;
      overlay.setAttribute('width',grid.scrollWidth);
      overlay.setAttribute('height',grid.scrollHeight);
      const visible=[...cells].filter(([,b])=>!b.disabled);
      for(const [r,f,s,g,a,b] of links){
        for(const [k,from] of visible){
          if(degree(k)!==a||(!repeats.checked&&k!==r+':'+f))continue;
          const [u,v]=k.split(':').map(Number);
          const key=(u+s-r)+':'+(v+g-f),to=cells.get(key);
          if(!to||to.disabled||degree(key)!==b)continue;
          const line=document.createElementNS(overlay.namespaceURI,'line');
          for(const [i,node] of [from,to].entries()){
            line.setAttribute('x'+(i+1),node.offsetLeft+node.offsetWidth/2);
            line.setAttribute('y'+(i+1),node.offsetTop+node.offsetHeight/2);
          }
          overlay.append(line);
        }
      }
    }
    repeats.onchange=drawLinks;
    const resize=new ResizeObserver(drawLinks);
    resize.observe(grid);
    function toggleMatches(key){
      if(linking)return;
      if(coloring)return editColor(key,true);
      markerEdits=true;
      saved.add(key);
      if(!sources.delete(key)){
        for(const other of sources)if(pitch(other)===pitch(key))sources.delete(other);
        sources.add(key);
      }
      show();
    }
    let press;
    function cancelPress(){
      clearTimeout(press?.timer);
      press=null;
    }
    function allowHold(cell,key){
      cell.oncontextmenu=e=>e.preventDefault();
      cell.onpointerdown=e=>{
        cancelPress();
        if(linking){cell.skipTap=false;return}
        if(!e.isPrimary || e.button!==0)return;
        cell.skipTap=true;
        cell.setPointerCapture(e.pointerId);
        press={id:e.pointerId,x:e.clientX,y:e.clientY,
          timer:setTimeout(()=>{if(dialog.open){press.held=true;toggleMatches(key)}},480)};
      };
      cell.onpointermove=e=>{
        if(e.pointerId===press?.id && Math.hypot(e.clientX-press.x,e.clientY-press.y)>9)cancelPress();
      };
      cell.onpointerup=cell.onpointercancel=cell.onlostpointercapture=e=>{
        if(e.pointerId===press?.id){
          cell.skipTap=e.type!=='pointerup'||!!press.held;
          cancelPress();
        }
      };
      cell.onkeydown=e=>{
        if(e.shiftKey && (e.key==='Enter'||e.key===' ')){
          e.preventDefault();if(!e.repeat)toggleMatches(key);
        }
      };
    }
    for(let row=rows.length-1;row>=0;row--){
      label(notes[rows[row]]);
      for(const fret of frets){
        const key=row+':'+fret,n=(rows[row]+fret)%12,i=(n-root+12)%12;
        const cell=button(input('labels').value==='notes'?notes[n]:intervals[i],e=>{
          if(e.detail && cell.skipTap)return;
          if(linking)return connect(key);
          if(coloring)return editColor(key,false);
          markerEdits=true;
          sources.delete(key);
          if(saved.has(key))saved.delete(key);else saved.add(key);
          show();
        });
        allowHold(cell,key);
        cell.setAttribute('aria-label','Row '+(row+1)+', fret '+fret+', '+notes[n]);
        cell.style.setProperty('--interval',colors[i]);
        cells.set(key,cell);grid.append(cell);
      }
    }
    const done=button('Done',()=>{
      if(markerEdits){
        input('positions').value=[...saved].map(k=>sources.has(k)?'+'+k:k).join(' ');
        input('markers').value=saved.size?'selected':'none';
      }
      if(connections){
        connections.value=links.map(edge=>edge.join(':')).join(' ');
        input('repeat_connections').checked=repeats.checked;
      }
      if(spelling)spelling.value=intervals.filter((name,i)=>name!==spellings[i][0]).join(' ');
      if(uncolored)uncolored.value=[...muted].join(' ');
      dialog.close();refresh();commit();
    });
    const modes=document.createElement('div');
    modes.className='matrix-modes';
    const markers=button('Markers',()=>{linking=false;start=null;spellingMode=false;coloring=false;show()});
    const color=button('Color',()=>{linking=false;start=null;spellingMode=false;coloring=true;show()});
    if(uncolored)modes.append(markers,color);
    const spell=button('Spelling',()=>{linking=false;start=null;spellingMode=true;coloring=false;show()});
    if(spelling)modes.append(spell);
    const linkMode=button('Connections',()=>{spellingMode=coloring=false;linking=true;show()});
    if(connections)modes.append(linkMode);
    const help=document.createElement('p');
    const unlink=button('Hide copies',()=>{markerEdits=true;sources.clear();show()});
    function setAll(on){
      if(coloring){
        cells.forEach((b,k)=>{if(!b.disabled)setColor(k,on)});
      }else{
        markerEdits=true;
        if(on)cells.forEach((_,k)=>saved.add(k));
        else {saved.clear();sources.clear()}
      }
      show();
    }
    const all=button('',()=>setAll(true)), clear=button('',()=>setAll(false));
    function show(){
      const linked=new Set([...sources].map(pitch));
      let count=0;
      grid.classList.toggle('editing-color',coloring);
      linkMode.setAttribute('aria-pressed',String(linking));
      repeatLabel.hidden=!linking;
      grid.classList.toggle('linking',linking);
      options.hidden=!spellingMode;
      all.hidden=clear.hidden=spellingMode||linking;
      spell.setAttribute('aria-pressed',String(spellingMode));
      markers.setAttribute('aria-pressed',String(!linking&&!coloring&&!spellingMode));
      color.setAttribute('aria-pressed',String(coloring));
      cells.forEach((b,key)=>{
        const state=sources.has(key)?'source':saved.has(key)?'kept':linked.has(pitch(key))?'copy':'hidden';
        const visible=markerEdits||originalMode==='selected'?state!=='hidden':originalMode==='all';
        const filled=visible&&!muted.has(key);
        b.dataset.marker=coloring?(visible?'kept':'hidden'):state;
        b.disabled=spellingMode||(coloring||linking)&&!visible;
        b.classList.toggle('link-start',linking&&key===start);
        if(input('labels').value!=='notes')b.textContent=intervals[(pitch(key)-root+12)%12];
        if(spellingMode||linking)b.dataset.marker=visible?'kept':'hidden';
        b.style.setProperty('--marker',input('colors').checked&&!muted.has(key)?'var(--interval)':'var(--fg)');
        b.setAttribute('aria-pressed',String(spellingMode||linking?visible:coloring?filled:state!=='hidden'));
        b.setAttribute('aria-description',coloring?(visible?(filled?'Colored':'Outline only'):'Hidden'):state);
        if(visible)count++;
      });
      unlink.hidden=linking||spellingMode||coloring||!sources.size;
      all.textContent=coloring?'Color all':'Select all shown';
      clear.textContent=coloring?'Clear colors':'Clear all';
      help.textContent=spellingMode?'Interval spelling applies to every matching position on this board. Note names stay the same.':coloring?
        (count?'Tap to change a fill. Hold to change all matching notes on this board.':'Choose markers in Markers first.')+
        (input('colors').checked?'':' Interval colors is off. Your choices will show when you turn it on.'):
        'Tap to keep a marker. Hold to show matching notes. Hold the double ring again to hide its dashed copies. Tap a copy to keep it.';
      done.textContent=spellingMode||coloring?'Done':markerEdits||originalMode==='selected'?'Keep '+count:'Done';
      if(linking){
        help.textContent=start?'Tap the other marker, or tap the first again to cancel.':
          'Tap two markers to connect them. Tap the same pair again to remove the link.';
        done.textContent='Done';
      }
      drawLinks();
      done.disabled=!input('grid').checked && !count;
    }
    dialog.innerHTML='<h3>Edit markers</h3>';
    const bar=document.createElement('div');bar.className='matrix-summary';
    bar.append(all,clear,unlink,button('Cancel',()=>dialog.close()),done);
    dialog.append(modes,help,options,repeatLabel,grid,bar);document.body.append(dialog);
    dialog.onclose=()=>{resize.disconnect();cancelPress();dialog.remove()};show();dialog.showModal();
  }
}
