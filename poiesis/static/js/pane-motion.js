// Graph and Contents both move the canvas and its toolbar. A transition may
// reverse its own motion, but must measure after the other pane has settled.
const active=new Map();

export function beginPaneMotion(name){
  const token={};
  token.done=new Promise(resolve=>{token.finish=()=>{
    if(active.get(name)===token)active.delete(name);
    resolve();
  };});
  active.get(name)?.finish();
  active.set(name,token);
  return token.finish;
}

export function afterPaneMotion(name,action){
  const pending=active.get(name);
  return pending ? pending.done.then(()=>afterPaneMotion(name,action)) : action();
}
