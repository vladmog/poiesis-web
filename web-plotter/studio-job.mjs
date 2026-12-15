// The editor and USB window share large drawings without stringifying them.
function database(){
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open('poiesis-usb-handoff',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('jobs');
    open.onsuccess=()=>resolve(open.result);
    open.onerror=()=>reject(open.error);
  });
}
export async function saveJob(job){
  const db=await database();
  const id=crypto.randomUUID();
  try {
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('jobs','readwrite');
      const store=tx.objectStore('jobs');
      // Studio allows one editor and reuses the same plot-review window.
      store.clear(); store.put(job,id);
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    });
    return id;
  } finally {db.close();}
}
export async function loadJob(id){
  const db=await database();
  try {
    return await new Promise((resolve,reject)=>{
      const request=db.transaction('jobs').objectStore('jobs').get(id);
      request.onsuccess=()=>request.result?resolve(request.result):reject(Error('Open USB Plot again in Studio.'));
      request.onerror=()=>reject(request.error);
    });
  } finally {db.close();}
}
