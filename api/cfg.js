// One function for all admin-saved settings (attachments, optics, skins, store, guns, debug), kept in D1.
// POST {password,name} reads, POST {password,name,map} saves. (Merged into a single file because Vercel's Hobby plan allows at most 12 functions.)
// Store: { "o:OutfitName": {price:200}, "a:HatName": {price:500,slot,scale,lift,fwd,flip}, "s:CamoName": {price:0}, ... }  price 0 = free.
// Access: { special:[gunId,...], users:{ PLAYERID:{name,guns:[gunId,...]} } }  gun ids as in admin > Guns (ak, m4, x_myfile ...). Admin only; players get their own list from api/account.js.
// Debug: { pass:"secret", features:{hitboxes:true,bothp:false,...}, players:{ PLAYERID:{name,pass,features:{...}} } }  (players = real-game debug access, checked in api/account.js action 'dbg'). The admin reads/saves it with the admin password.
//   The game checks it with POST {name:'debug',check:'<debug password>'} -> {ok,features} (the password itself is never sent back).
import {cfgRoute} from './_cfgmap.js';
import {cfgGet} from './_auth.js';
const NAMES=['attachments','optics','skins','store','guns','debug','access'];
const DEBUG_KEYS=['hitboxes','bothp','dmglog','stats','onehit','immortal','bothpset'];
export async function POST(request){
  const b=await request.clone().json().catch(()=>({}));
  if(!NAMES.includes(b.name))return Response.json({error:'Bad settings name'},{status:400});
  if(b.name==='debug'&&b.check!==undefined){
    await new Promise(r=>setTimeout(r,350));/* slows down password guessing */
    const c=(await cfgGet('config/debug.json'))||{},p=String(c.pass||'').trim();
    if(!p)return Response.json({error:'The debug menu is switched off. Set a debug password in the admin panel (Debug tab).'},{status:403});
    if(String(b.check||'').trim()!==p)return Response.json({error:'Wrong debug password'},{status:401});
    const f=c.features||{},out={};DEBUG_KEYS.forEach(k=>{out[k]=f[k]!==false});
    return Response.json({ok:true,scope:'test',features:out},{headers:{'Cache-Control':'no-store'}});
  }
  return cfgRoute(b.name)(request);
}
