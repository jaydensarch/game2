import {FOLD,ls,pub,configured,cfgGet} from './_auth.js';
export async function GET(){
  const m={guns:{},maps:[],chars:[],skins:[],optics:[],attachments:[],outfits:[],accessories:[],bodies:[],menu:[],store:{}},cfg={},nm=p=>p.replace(/\.[^.]+$/,'');
  if(configured())try{
    const keys=Object.keys(FOLD),lists=await Promise.all(keys.map(k=>ls(k)));
    for(let ki=0;ki<keys.length;ki++){const k=keys[ki];for(const x of lists[ki]){const n=nm(x.name),u=pub(k+'/'+encodeURIComponent(x.name))+'?v='+(Date.parse(x.updated_at||x.created_at||'')||0);
      if(k==='guns')m.guns[n]=u;else if(k==='optics')m.optics.push({key:n,name:n.replace(/[-_]/g,' '),url:u});else if(k==='attachments')m.attachments.push({key:n,name:n.replace(/[-_]/g,' '),url:u});else if(k==='characters')m.chars.push(u);
      else if(k==='skins')m.skins.push({name:n.replace(/[-_]/g,' '),key:n,url:u});
      else if(k==='outfits')m.outfits.push({name:n.replace(/[-_]/g,' '),key:n,url:u});else if(k==='accessories')m.accessories.push({name:n.replace(/[-_]/g,' '),key:n,url:u});
      else if(k==='bodies')m.bodies.push({name:n.replace(/[-_]/g,' '),key:n,url:u});
      else if(k==='menu')m.menu.push({name:n.replace(/[-_]/g,' '),key:n,url:u});
      else if(x.name.toLowerCase().endsWith('.json'))cfg[n]=u;else m.maps.push({key:n,name:n.replace(/[-_]/g,' '),url:u})}}
    m.menu.sort((a,b)=>a.key.localeCompare(b.key,undefined,{numeric:true}));
    await Promise.all(m.maps.filter(x=>cfg[x.key]).map(async x=>{try{x.cfg=await (await fetch(cfg[x.key])).json()}catch(e){}}));
    const names=[['optics','opticCfg'],['attachments','attCfg'],['skins','skinGuns'],['guns','gunCfg']];
    const [cs,st,ac]=await Promise.all([Promise.all(names.map(([k])=>cfgGet('config/'+k+'.json').catch(()=>null))),cfgGet('config/store.json').catch(()=>null),cfgGet('config/access.json').catch(()=>null)]);
    names.forEach(([k,f],i)=>{if(cs[i])m[f]=cs[i]});
    if(st)m.store=st;
    if(ac&&Array.isArray(ac.special))m.special=ac.special;
    if(ac&&ac.levels&&typeof ac.levels==='object'){m.gunLevels={};for(const k in ac.levels){const n=Math.floor(+ac.levels[k]);if(n>1)m.gunLevels[k]=Math.min(100,n)}}
  }catch(e){m.error=e.message}
  return Response.json(m,{headers:{'Cache-Control':m.error?'no-store':'public, s-maxage=30, stale-while-revalidate=600'}});
}
