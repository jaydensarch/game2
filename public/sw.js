/* Strike Zone model cache. Models download one time, then load from the device.
   Storage URLs carry ?v=<timestamp>, so a changed model has a new URL and is fetched again.
   Files inside /anims and /characters have no version: change CACHE below (v1 -> v2) when you replace one. */
const CACHE='sz-models-v1';
const MODEL=/\.(glb|gltf|obj|bin)$/i;
const DRACO=u=>u.hostname==='cdn.jsdelivr.net'&&u.pathname.includes('/three@0.128.0/');
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil((async()=>{
  for(const k of await caches.keys())if(k.startsWith('sz-models-')&&k!==CACHE)await caches.delete(k);
  await self.clients.claim();
})()));
async function store(u,res){
  try{
    const c=await caches.open(CACHE);
    if(u.search)for(const k of await c.keys()){const ku=new URL(k.url);if(ku.origin===u.origin&&ku.pathname===u.pathname&&ku.search!==u.search)await c.delete(k)}
    await c.put(u.href,res);
  }catch(_){}
}
self.addEventListener('fetch',e=>{
  const r=e.request;
  if(r.method!=='GET'||r.headers.has('range'))return;
  const u=new URL(r.url);
  if(u.protocol!=='https:'||!(MODEL.test(u.pathname)||DRACO(u)))return;
  e.respondWith((async()=>{
    const c=await caches.open(CACHE),hit=await c.match(u.href);
    if(hit)return hit;
    const res=await fetch(r);
    if(res.ok&&res.status===200&&res.type!=='opaque')e.waitUntil(store(u,res.clone()));
    return res;
  })());
});
