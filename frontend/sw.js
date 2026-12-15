self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  const base=new URL(self.registration.scope).pathname;
  const path=url.pathname.startsWith(base)?'/'+url.pathname.slice(base.length):url.pathname;
  if(url.origin!==location.origin||!path.startsWith('/api/')) return;
  event.respondWith((async()=>{
    const page=await clients.get(event.clientId);
    if(!page) return new Response('Open this resource from Studio.',{status:409});
    const channel=new MessageChannel();
    const response=new Promise(resolve=>{channel.port1.onmessage=({data})=>{
      channel.port1.close();resolve(new Response(data.status===204?null:data.body,{status:data.status,headers:data.headers}));
    };});
    page.postMessage({method:event.request.method,url:path+url.search,headers:Object.fromEntries(event.request.headers),body:await event.request.arrayBuffer()},[channel.port2]);
    return response;
  })());
});
