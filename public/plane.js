/* Ar 234 Blitz: flown only by the owner account (PILOT_USERNAME on Vercel). V = in/out, W/S = throttle, mouse = steer, fire = guns, jump = bomb */
(()=>{
let tpl=null,loading=0,F=null,others={},bombs=[],fx=[],gG=null,btn=null;
const ray=new T.Raycaster(),V3=(x,y,z)=>new T.Vector3(x,y,z);
const pilot=()=>{const p=ACC.cur();return !!(p&&p.pilot)};
const load=()=>{if(tpl||loading)return;loading=1;new T.GLTFLoader().load('/models/ar234.glb',g=>{const m=g.scene;m.rotation.y=Math.PI/2;/* model nose is +X, game forward is -Z */
 const w=new T.Group();w.add(m);const c=new T.Box3().setFromObject(w).getCenter(V3());m.position.sub(c);tpl=w},undefined,e=>{loading=0;console.warn('[plane] model failed',e)})};
const make=()=>{const g=new T.Group();g.rotation.order='YXZ';g.add(tpl.clone(true));g.add(new T.HemisphereLight(0xffffff,0x444444,.35));return g};
const solids=()=>G.mo&&typeof MM!=='undefined'?MM:walls;
const foes=()=>bots.filter(b=>!b.ally&&b.alive).concat(MPO.on?MPO.foes():[]);
function toggle(){
 if(!running||!pilot()||G.over||P.dead>0)return;
 if(F){exit();return}
 if(!tpl){load();return}
 const g=make();scene.add(g);
 F={g,from:[P.x,P.y,P.z],x:P.x,y:P.y+22,z:P.z,yaw:P.yaw,pitch:0,roll:0,v:14,gun:0,bomb:0,fog:scene.fog&&[scene.fog.near,scene.fog.far]};
 P.pitch=0;P.zoom=0;if(scene.fog){scene.fog.near=90;scene.fog.far=380}
}
function exit(){
 if(!F)return;scene.remove(F.g);
 if(F.fog&&scene.fog){scene.fog.near=F.fog[0];scene.fog.far=F.fog[1]}
 P.x=F.from[0];P.y=P.gy=F.from[1];P.z=F.from[2];P.vy=0;P.lx=null;P.fire=0;F=null;
 if(MPO.on)MPO.bcast({y:'pl',on:0});
}
function boom(at){
 const m=new T.Mesh(new T.SphereGeometry(1,12,8),new T.MeshBasicMaterial({color:0xffa030,transparent:true,depthWrite:false}));
 m.position.copy(at);scene.add(m);fx.push({m,t:0});beep(60,.5,.6);
}
function bombStep(dt){
 bombs=bombs.filter(b=>{
  b.v.y-=18*dt;const step=b.v.clone().multiplyScalar(dt),len=step.length();
  ray.set(b.m.position,step.clone().normalize());ray.far=len;
  const h=ray.intersectObjects(solids())[0];b.m.position.add(step);
  if(!h&&b.m.position.y>0)return true;
  const at=h?h.point:b.m.position;scene.remove(b.m);boom(at);if(MPO.on)MPO.bcast({y:'bm',p:at.toArray()});
  for(const f of foes()){const d=f.g.position.distanceTo(at);if(d<9)hurt(f,Math.round(200*(1-d/12)))}
  return false});
 fx=fx.filter(e=>{e.t+=dt;e.m.scale.setScalar(1+e.t*16);e.m.material.opacity=Math.max(0,1-e.t*2);if(e.t<.5)return true;scene.remove(e.m);return false});
}
function fly(dt){
 look(dt);
 const thr=((dn('fwd')?1:0)-(dn('back')?1:0))||GP.mz||TC.mz;
 F.v=Math.max(8,Math.min(32,F.v+thr*14*dt));
 P.pitch=Math.max(-.8,Math.min(.8,P.pitch));
 let dy=Math.atan2(Math.sin(P.yaw-F.yaw),Math.cos(P.yaw-F.yaw));
 F.yaw+=Math.max(-1.3*dt,Math.min(1.3*dt,dy));
 F.pitch+=(P.pitch-F.pitch)*Math.min(1,dt*3);
 F.roll+=(Math.max(-.8,Math.min(.8,dy*1.5))-F.roll)*Math.min(1,dt*4);
 const fw=V3(-Math.sin(F.yaw)*Math.cos(F.pitch),Math.sin(F.pitch),-Math.cos(F.yaw)*Math.cos(F.pitch));
 F.x+=fw.x*F.v*dt;F.y+=fw.y*F.v*dt;F.z+=fw.z*F.v*dt;
 F.y=Math.max(8,Math.min(90,F.y));
 const r=Math.hypot(F.x,F.z),R=110;if(r>R){F.x*=R/r;F.z*=R/r;P.yaw+=dt*1.5}
 F.g.position.set(F.x,F.y,F.z);F.g.rotation.set(0,F.yaw,0);F.g.rotateX(F.pitch);F.g.rotateZ(F.roll);
 cam.position.set(F.x-fw.x*20,F.y-fw.y*20+6,F.z-fw.z*20);cam.rotation.set(F.pitch-.08,F.yaw,0);
 cam.fov=S.fov;cam.updateProjectionMatrix();cam.updateMatrixWorld();
 P.x=F.x;P.z=F.z;P.y=P.gy=F.y;P.vy=0;P.hp=PKMAX();P.moving=0;
 F.gun-=dt;F.bomb-=dt;
 if(P.fire&&F.gun<=0){
  F.gun=.09;const list=foes();
  ray.setFromCamera(new T.Vector2((Math.random()-.5)*.02,(Math.random()-.5)*.02),cam);ray.far=300;
  const h=ray.intersectObjects(solids().concat(list.flatMap(b=>b.ms)))[0],end=h?h.point:ray.ray.at(150,V3());
  if(h){const f=list.find(b=>b.ms.includes(h.object));if(f)hurt(f,34)}
  for(const s of [-1,1]){const x=F.x+Math.cos(F.yaw)*s*1.2,z=F.z-Math.sin(F.yaw)*s*1.2;tracer(x,z,end.x,end.y,end.z,F.y)}
  if(MPO.on)MPO.shot(ray.ray,h?h.distance:80);beep(140,.04,.15);
 }
 if(dn('jump')&&F.bomb<=0){
  F.bomb=1.2;const m=new T.Mesh(new T.SphereGeometry(.45,8,6),new T.MeshBasicMaterial({color:0x222222}));
  m.scale.z=2;m.rotation.y=F.yaw;m.position.set(F.x,F.y-1.5,F.z);scene.add(m);bombs.push({m,v:fw.clone().multiplyScalar(F.v)});
 }
 if(MPO.on&&(F.net=(F.net||0)-dt)<=0){F.net=.1;MPO.bcast({y:'pl',on:1,p:[F.x,F.y,F.z,F.yaw,F.pitch,F.roll].map(n=>Math.round(n*100)/100)})}
}
const base=tick;
tick=function(dt){
 if(G!==gG){gG=G;F=null;bombs=[];fx=[];others={}}
 const can=pilot()&&!G.over&&!(G.mode==0&&G.pb>0);
 if(pilot())load();
 btn.style.display=can&&running?'block':'none';btn.textContent=F?'✈ Exit (V)':'✈ Fly (V)';
 if(F&&(G.over||P.dead>0))exit();
 bombStep(dt);
 if(!F)return base(dt);
 fly(dt);vm.visible=false;SCP.style.display='none';
 bots.forEach(b=>botTick(b,dt));if(MPO.on)MPO.tick(dt);modeTick(dt);
 if(F)P.hp=PKMAX();
 $('inf').textContent=G.inf;$('pr').textContent=`Ar 234 · speed ${Math.round(F?F.v:0)} · W/S throttle · fire: guns · jump: bomb`;
};
const rx=MPO.rx;
MPO.rx=function(p){
 if(!p||(p.y!='pl'&&p.y!='bm'))return rx(p);
 if(!MPO.on||!scene||!MPO.roster[p.i])return;
 if(p.y=='bm'){boom(V3().fromArray(p.p));return}
 let g=others[p.i];
 if(!p.on){if(g){scene.remove(g);delete others[p.i]}return}
 if(!tpl){load();return}
 if(!g){g=others[p.i]=make();scene.add(g)}
 const [x,y,z,a,b,c]=p.p;g.position.set(x,y,z);g.rotation.set(0,a,0);g.rotateX(b);g.rotateZ(c);
};
btn=document.createElement('button');btn.style.cssText='position:fixed;right:16px;top:45%;z-index:50;display:none;padding:10px 16px;font:600 16px sans-serif';
btn.onclick=()=>{toggle();btn.blur()};btn.addEventListener('touchstart',e=>{e.preventDefault();toggle()});document.body.append(btn);
addEventListener('keydown',e=>{if(e.code=='KeyV'&&!e.repeat&&!/INPUT|TEXTAREA/.test(e.target.tagName))toggle()});
})();
