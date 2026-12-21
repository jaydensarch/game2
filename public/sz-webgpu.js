/* =====================================================================================================================
   Strike Zone WebGPU renderer
   ---------------------------------------------------------------------------------------------------------------------
   The game keeps using Three.js r128 for everything on the CPU side (scene graph, GLB loading, skeletons, animation,
   raycasting). This file replaces only the *drawing*: it walks the same Three scene and renders it with WebGPU.

     const ren = SZGPU.create(THREE, {antialias:true, shadows:3});   // same methods the game already calls on WebGLRenderer

   What it adds over the old WebGL path
     - Cascaded sun shadows (3 cascades, soft PCF with per-pixel rotated Vogel disk, normal-offset + slope bias, texel snapping)
     - Shadows also fall on the first-person gun/arms (the viewmodel scene shares the world sun and shadow maps)
     - GGX specular + fake sky/ground reflections on MeshStandardMaterial (GLB maps), analytic sun glow
     - Gradient sky dome with sun disc/halo that blends into the fog colour
     - Soft highlight roll-off (keeps the old look, but bright areas no longer clip flat white)
     - 4x MSAA
   If WebGPU is missing, fails to start, is lost, or keeps raising errors, the renderer swaps itself for a normal
   THREE.WebGLRenderer on a fresh canvas, so the game always runs.
   Add ?gpu=0 to the address to force the old WebGL renderer.
   ===================================================================================================================== */
(function () {
'use strict';
if (window.SZGPU) return;

/* ------------------------------------------------------------------------------------------------------------------
   Constants
   ------------------------------------------------------------------------------------------------------------------ */
const FRAME_FLOATS = 208, FRAME_STRIDE = 1024;             // Frame uniform: 832 bytes, padded to 1024
const OBJ_FLOATS = 64, OBJ_STRIDE = 256;                   // per-object uniform slot (dynamic offset)
const MAT_FLOATS = 24;                                     // per-material uniform (96 bytes)
const DEPTH_FMT = 'depth32float', SHADOW_FMT = 'depth32float';
const K_BASIC = 0, K_LAMBERT = 1, K_STANDARD = 2, K_SPRITE = 3, K_LINE = 4;
const SHADOW_TIERS = [null, { n: 2, size: 1024, taps: 6, rad: 1.6 }, { n: 3, size: 1536, taps: 10, rad: 1.8 }, { n: 3, size: 2048, taps: 14, rad: 2.0 }];

/* ------------------------------------------------------------------------------------------------------------------
   WGSL
   ------------------------------------------------------------------------------------------------------------------ */
const WGSL_HEAD = /* wgsl */`
const PI: f32 = 3.14159265;
struct Frame {
  viewProj: mat4x4f, view: mat4x4f, proj: mat4x4f, camWorld: mat4x4f,
  camPos: vec4f, fogColor: vec4f, fogRange: vec4f,
  sunDir: vec4f, sunColor: vec4f,
  hemiSky: vec4f, hemiGround: vec4f, hemiDir: vec4f, ambient: vec4f,
  pPos: array<vec4f, 4>, pCol: array<vec4f, 4>,
  misc: vec4f, splits: vec4f, shP: vec4f, texelW: vec4f,
  shM: array<mat4x4f, 3>,
  look: vec4f, skyZen: vec4f, skyHor: vec4f,
};
struct Mat { color: vec4f, emissive: vec4f, params: vec4f, uv0: vec4f, uv1: vec4f, extra: vec4f };
struct Obj { model: mat4x4f, n0: vec4f, n1: vec4f, n2: vec4f, extra: vec4f, bind: mat4x4f, bindInv: mat4x4f };
@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var shadowTex: texture_depth_2d_array;
@group(0) @binding(2) var shadowSamp: sampler_comparison;
@group(1) @binding(0) var<uniform> M: Mat;
@group(1) @binding(1) var tMap: texture_2d<f32>;
@group(1) @binding(2) var tAlpha: texture_2d<f32>;
@group(1) @binding(3) var tNrm: texture_2d<f32>;
@group(1) @binding(4) var tMR: texture_2d<f32>;
@group(1) @binding(5) var tEm: texture_2d<f32>;
@group(1) @binding(6) var tAO: texture_2d<f32>;
@group(1) @binding(7) var samp: sampler;
@group(2) @binding(0) var<uniform> O: Obj;
@group(2) @binding(1) var<storage, read> bones: array<mat4x4f>;
`;

/* Vertex inputs depend on what the material and geometry need (s.N normals, s.UV uvs, s.VCOL colours, s.SKIN bones). */
function vertexInputs(s) {
  let l = 0, a = '@location(0) pos: vec3f,\n';
  l = 1;
  if (s.N) a += `@location(${l++}) nrm: vec3f,\n`;
  if (s.UV) a += `@location(${l++}) uv: vec2f,\n`;
  if (s.VCOL) a += `@location(${l++}) col: vec4f,\n`;
  if (s.SKIN) { a += `@location(${l++}) sidx: vec4u,\n@location(${l++}) swt: vec4f,\n`; }
  return `struct VIn {\n${a}};\n`;
}
function skinCode(s) {
  if (!s.SKIN) return '';
  return `
  let bb = u32(O.extra.x);
  let sk = bones[bb + v.sidx.x] * v.swt.x + bones[bb + v.sidx.y] * v.swt.y + bones[bb + v.sidx.z] * v.swt.z + bones[bb + v.sidx.w] * v.swt.w;
  let sm = O.bindInv * sk * O.bind;
  lp = sm * lp;
  ${s.N ? 'ln = (sm * vec4f(ln, 0.0)).xyz;' : ''}`;
}

function genMesh(s) {
  const lit = s.kind === K_LAMBERT || s.kind === K_STANDARD, std = s.kind === K_STANDARD;
  const anyTex = s.UV;
  return WGSL_HEAD + vertexInputs(s) + `
struct VOut {
  @builtin(position) p: vec4f,
  @location(0) wpos: vec3f,
  @location(1) wnrm: vec3f,
  @location(2) uv: vec2f,
  @location(3) col: vec4f,
  @location(4) vd: f32,
};
@vertex fn vs(v: VIn) -> VOut {
  var lp = vec4f(v.pos, 1.0);
  var ln = ${s.N ? 'v.nrm' : 'vec3f(0.0, 1.0, 0.0)'};
  ${skinCode(s)}
  let wp = O.model * lp;
  var o: VOut;
  o.p = F.viewProj * wp;
  o.wpos = wp.xyz;
  o.wnrm = O.n0.xyz * ln.x + O.n1.xyz * ln.y + O.n2.xyz * ln.z;
  o.uv = ${s.UV ? 'v.uv' : 'vec2f(0.0)'};
  o.col = ${s.VCOL ? 'v.col' : 'vec4f(1.0)'};
  o.vd = -(F.view * wp).z;
  return o;
}

fn tonemap(c: vec3f) -> vec3f {
  let k = 0.75;
  let m = max(max(c.r, c.g), c.b);
  if (m <= k) { return c; }
  let t = k + (1.0 - k) * (1.0 - exp(-(m - k) / (1.0 - k)));
  return c * (t / m);
}
fn ign(p: vec2f) -> f32 { return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))); }

fn shadowFactor(wp: vec3f, N: vec3f, NoL: f32, vd: f32, fragXY: vec2f) -> f32 {
  let nc = u32(F.misc.z);
  var ci = 0u;
  if (vd > F.splits.x && nc > 1u) { ci = 1u; }
  if (vd > F.splits.y && nc > 2u) { ci = 2u; }
  var lastSplit = F.splits.x;
  if (nc > 1u) { lastSplit = F.splits.y; }
  if (nc > 2u) { lastSplit = F.splits.z; }
  if (vd >= lastSplit) { return 1.0; }
  let tw = F.texelW[ci];
  let off = N * (tw * F.shP.y * (1.5 - NoL));
  let sp = F.shM[ci] * vec4f(wp + off, 1.0);
  let uvq = vec2f(sp.x * 0.5 + 0.5, 0.5 - sp.y * 0.5);
  if (uvq.x < 0.0 || uvq.x > 1.0 || uvq.y < 0.0 || uvq.y > 1.0 || sp.z > 1.0) { return 1.0; }
  let n = u32(F.look.w);
  let rot = ign(fragXY) * 6.2831853;
  let texel = F.shP.x * F.shP.w;
  var acc = 0.0;
  for (var k = 0u; k < n; k = k + 1u) {
    let r = sqrt((f32(k) + 0.5) / f32(n));
    let th = f32(k) * 2.39996323 + rot;
    let o2 = vec2f(cos(th), sin(th)) * r * texel;
    acc = acc + textureSampleCompareLevel(shadowTex, shadowSamp, uvq + o2, i32(ci), sp.z);
  }
  let vis = acc / f32(n);
  let fade = 1.0 - smoothstep(lastSplit * 0.82, lastSplit, vd);
  return mix(1.0, vis, fade * F.shP.z);
}
${std ? `
fn envBRDF(F0: vec3f, rough: f32, NoV: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = rough * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return F0 * ab.x + vec3f(ab.y);
}` : ''}

@fragment fn fs(i: VOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  var uv = vec2f(0.0);
  ${anyTex ? 'uv = vec2f(dot(M.uv0.xyz, vec3f(i.uv, 1.0)), dot(M.uv1.xyz, vec3f(i.uv, 1.0)));' : ''}
  var base = M.color.rgb;
  var alpha = M.color.a;
  ${s.VCOL ? 'base = base * i.col.rgb;' : ''}
  ${s.MAP ? 'let tcol = textureSample(tMap, samp, uv); base = base * tcol.rgb; alpha = alpha * tcol.a;' : ''}
  ${s.ALPHAMAP ? 'alpha = alpha * textureSample(tAlpha, samp, uv).g;' : ''}
  ${s.NRM ? 'let tnrm = textureSample(tNrm, samp, uv).xyz;' : ''}
  ${s.MR ? 'let tmr = textureSample(tMR, samp, uv).rgb;' : ''}
  ${s.EM ? 'let tem = textureSample(tEm, samp, uv).rgb;' : ''}
  ${s.AO ? 'let tao = textureSample(tAO, samp, uv).r;' : ''}
  let fdx = dpdx(i.wpos);
  let fdy = dpdy(i.wpos);
  ${s.NRM ? 'let uvx = dpdx(uv); let uvy = dpdy(uv);' : ''}
  ${s.AT ? 'if (alpha < M.params.z) { discard; }' : ''}
  var col = base;
  ${lit ? `
  let V = normalize(F.camPos.xyz - i.wpos);
  var N = ${s.N ? 'normalize(i.wnrm)' : 'normalize(cross(fdx, fdy))'};
  ${s.N ? (s.side === 2 ? 'if (!ff) { N = -N; }' : s.side === 1 ? 'N = -N;' : '') : 'if (dot(N, V) < 0.0) { N = -N; }'}
  ${s.NRM ? `
  {
    let q1perp = cross(fdy, N);
    let q0perp = cross(N, fdx);
    let T = q1perp * uvx.x + q0perp * uvy.x;
    let B = q1perp * uvx.y + q0perp * uvy.y;
    let det = max(dot(T, T), dot(B, B));
    let sc = select(inverseSqrt(det), 0.0, det == 0.0);
    var mn = tnrm * 2.0 - 1.0;
    mn = vec3f(mn.xy * M.extra.xy, mn.z);
    N = normalize(T * (mn.x * sc) + B * (mn.y * sc) + N * mn.z);
  }` : ''}
  var metal = ${std ? 'M.params.x' : '0.0'};
  var rough = ${std ? 'M.params.y' : '1.0'};
  ${std && s.MR ? 'rough = rough * tmr.g; metal = metal * tmr.b;' : ''}
  var aoI = 1.0;
  ${s.AO ? 'aoI = (tao - 1.0) * M.params.w + 1.0;' : ''}
  let NoV = max(dot(N, V), 0.0001);
  let diffC = base * (1.0 - metal);

  let hw = 0.5 + 0.5 * dot(N, F.hemiDir.xyz);
  let irr = mix(F.hemiGround.rgb, F.hemiSky.rgb, hw) + F.ambient.rgb;
  var direct = vec3f(0.0);
  var specD = vec3f(0.0);
  let L = F.sunDir.xyz;
  let NoL = max(dot(N, L), 0.0);
  var sh = 1.0;
  if (F.sunColor.w > 0.5 && NoL > 0.0) {
    if (F.misc.y > 0.5) { sh = shadowFactor(i.wpos, normalize(i.wnrm), NoL, i.vd, i.p.xy); }
    direct = F.sunColor.rgb * (NoL * sh);
  }
  ${std ? `
  let F0 = mix(vec3f(0.04), base, metal);
  let rr = clamp(rough, 0.06, 1.0);
  let a2 = rr * rr * rr * rr;
  if (F.sunColor.w > 0.5 && NoL > 0.0) {
    let H = normalize(L + V);
    let NoH = max(dot(N, H), 0.0);
    let VoH = max(dot(V, H), 0.0);
    let dd = NoH * NoH * (a2 - 1.0) + 1.0;
    let D = a2 / (PI * dd * dd);
    let Vis = 0.5 / (NoL * sqrt(NoV * NoV * (1.0 - a2) + a2) + NoV * sqrt(NoL * NoL * (1.0 - a2) + a2));
    let Fr = F0 + (vec3f(1.0) - F0) * pow(1.0 - VoH, 5.0);
    specD = F.sunColor.rgb * (D * Vis * PI * NoL * sh) * Fr * F.look.y;
  }` : ''}
  for (var li = 0u; li < u32(F.misc.x); li = li + 1u) {
    let dv = F.pPos[li].xyz - i.wpos;
    let d = length(dv);
    let cut = F.pPos[li].w;
    var att = 1.0;
    if (cut > 0.0) { att = pow(clamp(1.0 - d / cut, 0.0, 1.0), F.pCol[li].w); } else { att = 1.0 / max(pow(d, F.pCol[li].w), 0.01); }
    direct = direct + F.pCol[li].rgb * (max(dot(N, dv / max(d, 0.0001)), 0.0) * att);
  }
  var lightOut = diffC * (irr * aoI + direct) + specD;
  ${std ? `
  let R = reflect(-V, N);
  let envC = mix(F.hemiGround.rgb * 0.6, F.hemiSky.rgb, smoothstep(-0.25, 0.45, R.y));
  lightOut = lightOut + envC * envBRDF(F0, rr, NoV) * aoI * F.look.z * (0.35 + 0.65 * smoothstep(0.0, 0.5, hw));` : ''}
  col = lightOut;
  ` : ''}
  ${(lit && s.EM) ? 'col = col + M.emissive.rgb * tem;' : (lit ? 'col = col + M.emissive.rgb;' : '')}
  ${lit ? 'col = tonemap(col * F.look.x);' : ''}
  ${s.FOG ? 'let fogF = smoothstep(F.fogRange.x, F.fogRange.y, i.vd); col = mix(col, F.fogColor.rgb, fogF * F.fogColor.w);' : ''}
  return vec4f(col, alpha);
}
`;
}

function genSprite(s) {
  return WGSL_HEAD + `
struct VOut { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) vd: f32 };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var cs = array<vec2f, 6>(vec2f(-0.5, -0.5), vec2f(0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, 0.5));
  let c = cs[vi];
  let sx = length(O.model[0].xyz);
  let sy = length(O.model[1].xyz);
  var mv = F.view * (O.model * vec4f(0.0, 0.0, 0.0, 1.0));
  let q = (c - (O.extra.yz - vec2f(0.5))) * vec2f(sx, sy);
  let cr = cos(M.extra.w);
  let sr = sin(M.extra.w);
  mv = vec4f(mv.x + cr * q.x - sr * q.y, mv.y + sr * q.x + cr * q.y, mv.z, mv.w);
  var o: VOut;
  o.p = F.proj * mv;
  o.uv = c + vec2f(0.5);
  o.vd = -mv.z;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f {
  var uv = vec2f(dot(M.uv0.xyz, vec3f(i.uv, 1.0)), dot(M.uv1.xyz, vec3f(i.uv, 1.0)));
  var col = M.color.rgb;
  var alpha = M.color.a;
  ${s.MAP ? 'let t = textureSample(tMap, samp, uv); col = col * t.rgb; alpha = alpha * t.a;' : ''}
  ${s.AT ? 'if (alpha < M.params.z) { discard; }' : ''}
  ${s.FOG ? 'let fogF = smoothstep(F.fogRange.x, F.fogRange.y, i.vd); col = mix(col, F.fogColor.rgb, fogF * F.fogColor.w);' : ''}
  return vec4f(col, alpha);
}
`;
}

function genShadow(s) {
  return WGSL_HEAD + vertexInputs(s) + `
struct SOut { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vs(v: VIn) -> SOut {
  var lp = vec4f(v.pos, 1.0);
  var ln = vec3f(0.0, 1.0, 0.0);
  ${skinCode(Object.assign({}, s, { N: false }))}
  let wp = O.model * lp;
  var o: SOut;
  o.p = F.viewProj * wp;
  o.uv = ${s.UV ? 'v.uv' : 'vec2f(0.0)'};
  return o;
}
${s.AT ? `
@fragment fn fs(i: SOut) {
  let uv = vec2f(dot(M.uv0.xyz, vec3f(i.uv, 1.0)), dot(M.uv1.xyz, vec3f(i.uv, 1.0)));
  let a = textureSample(tMap, samp, uv).a * M.color.a;
  if (a < M.params.z) { discard; }
}` : ''}
`;
}

const WGSL_SKY = WGSL_HEAD + `
struct SkyOut { @builtin(position) p: vec4f, @location(0) ndc: vec2f };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> SkyOut {
  var ps = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: SkyOut;
  o.p = vec4f(ps[vi], 1.0, 1.0);
  o.ndc = ps[vi];
  return o;
}
@fragment fn fs(i: SkyOut) -> @location(0) vec4f {
  let ray = vec3f(i.ndc.x / F.proj[0][0], i.ndc.y / F.proj[1][1], -1.0);
  let dir = normalize((F.camWorld * vec4f(ray, 0.0)).xyz);
  let up = dir.y;
  let hor = F.skyHor.rgb;
  let zen = F.skyZen.rgb;
  var sky = mix(hor, zen, pow(clamp(up, 0.0, 1.0), 0.5));
  sky = mix(sky, hor * 0.82, clamp(-up * 5.0, 0.0, 1.0));
  if (F.sunColor.w > 0.5) {
    let sd = max(dot(dir, F.sunDir.xyz), 0.0);
    let tint = vec3f(1.0, 0.92, 0.78);
    sky = sky + tint * (pow(sd, 6.0) * 0.10 + pow(sd, 64.0) * 0.28 + smoothstep(0.9993, 0.9998, sd) * 2.2) * F.look.x * step(-0.02, up);
  }
  return vec4f(sky, 1.0);
}
`;

const WGSL_BLIT = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
struct VO { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> VO {
  var ps = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VO;
  o.p = vec4f(ps[vi], 0.0, 1.0);
  o.uv = vec2f((ps[vi].x + 1.0) * 0.5, 1.0 - (ps[vi].y + 1.0) * 0.5);
  return o;
}
@fragment fn fs(i: VO) -> @location(0) vec4f { return textureSample(src, smp, i.uv); }
`;

/* ------------------------------------------------------------------------------------------------------------------
   Helpers
   ------------------------------------------------------------------------------------------------------------------ */
function toF32(a, n, fillLast) {
  const c = a.count, out = new Float32Array(c * n), isz = a.itemSize;
  const src = a.isInterleavedBufferAttribute ? a.data.array : a.array;
  let sc = 1;
  if (a.normalized) {
    if (src instanceof Int8Array) sc = 1 / 127; else if (src instanceof Int16Array) sc = 1 / 32767;
    else if (src instanceof Uint8Array) sc = 1 / 255; else if (src instanceof Uint16Array) sc = 1 / 65535;
  }
  const m = Math.min(n, isz);
  for (let i = 0; i < c; i++) {
    const o = i * n;
    out[o] = a.getX(i) * sc;
    if (m > 1) out[o + 1] = a.getY(i) * sc;
    if (m > 2) out[o + 2] = a.getZ(i) * sc;
    if (m > 3) out[o + 3] = a.getW(i) * sc;
    for (let k = m; k < n; k++) out[o + k] = (k === n - 1 && fillLast !== undefined) ? fillLast : 0;
  }
  return out;
}
function toU32x4(a) {
  const c = a.count, out = new Uint32Array(c * 4), m = Math.min(4, a.itemSize);
  for (let i = 0; i < c; i++) {
    out[i * 4] = a.getX(i);
    if (m > 1) out[i * 4 + 1] = a.getY(i);
    if (m > 2) out[i * 4 + 2] = a.getZ(i);
    if (m > 3) out[i * 4 + 3] = a.getW(i);
  }
  return out;
}
const WRAP = { 1000: 'repeat', 1001: 'clamp-to-edge', 1002: 'mirror-repeat' };

/* ------------------------------------------------------------------------------------------------------------------
   Renderer
   ------------------------------------------------------------------------------------------------------------------ */
class SZRenderer {
  constructor(T, opts) {
    this.T = T; this.opts = opts || {};
    this.canvas = document.createElement('canvas');
    this.canvas.style.display = 'block';
    this._pr = 1; this._w = 300; this._h = 150;
    this._autoClear = true;
    this.fb = null; this.ready = false; this.lost = false;
    this.backend = 'webgpu';
    this.msaa = this.opts.antialias === false ? 1 : 4;
    this.shadowQuality = this.opts.shadows == null ? 3 : this.opts.shadows | 0;
    this.shadowDist = 150;
    this.look = { sun: 1.3, hemi: 0.78, exposure: 1, spec: 1, env: 1 };
    this._info = { render: { calls: 0, triangles: 0, frame: 0, points: 0, lines: 0 }, memory: { textures: 0, geometries: 0 } };
    this._caps = { isWebGL2: true, isWebGPU: true, maxTextureSize: 8192, getMaxAnisotropy: () => 16 };
    this._rl = { dispose() {} };
    this._obrErr = 0; this._target = null; this._pendCanvas = { color: true, depth: true }; this._curTex = null; this._clearCol = [0, 0, 0, 1];
    this._ctxId = 0; this._errs = 0; this._bad = 0; this._t0 = performance.now();
    this._texMap = new WeakMap(); this._geoMap = new WeakMap(); this._attrMap = new WeakMap(); this._matMap = new WeakMap(); this._rtTex = new WeakMap();
    this._pipes = new Map(); this._samplers = new Map(); this._shaders = new Map(); this._poTab = [null];
    this._uid = 0; this._world = null; this._lastShadow = null;
    this._init().catch(e => this._fallback('init failed: ' + (e && e.message || e)));
  }

  /* ----- three.js WebGLRenderer-compatible surface ----- */
  get domElement() { return this.fb ? this.fb.domElement : this.canvas; }
  get info() { return this.fb ? this.fb.info : this._info; }
  get capabilities() { return this.fb ? this.fb.capabilities : this._caps; }
  get renderLists() { return this.fb ? this.fb.renderLists : this._rl; }
  get autoClear() { return this.fb ? this.fb.autoClear : this._autoClear; }
  set autoClear(v) { this._autoClear = v; if (this.fb) this.fb.autoClear = v; }
  getContext() { return this.fb ? this.fb.getContext() : { isContextLost: () => this.lost }; }
  getPixelRatio() { return this.fb ? this.fb.getPixelRatio() : this._pr; }
  setPixelRatio(r) { this._pr = r; if (this.fb) this.fb.setPixelRatio(r); else this._resizeCanvas(); }
  setSize(w, h) { this._w = w; this._h = h; if (this.fb) this.fb.setSize(w, h); else this._resizeCanvas(); }
  setClearColor(c, a) { const k = new this.T.Color(c); this._clearCol = [k.r, k.g, k.b, a == null ? 1 : a]; if (this.fb) this.fb.setClearColor(c, a); }
  getRenderTarget() { return this.fb ? this.fb.getRenderTarget() : this._target; }
  setRenderTarget(rt) { if (this.fb) return this.fb.setRenderTarget(rt); this._target = rt || null; if (rt && this.ready) this._rtGet(rt); }
  clear(c, d, s) {
    if (this.fb) return this.fb.clear(c, d, s);
    const p = this._pend(this._target);
    if (c !== false) p.color = true;
    if (d !== false) p.depth = true;
  }
  clearDepth() { if (this.fb) return this.fb.clearDepth(); this._pend(this._target).depth = true; }
  compile() { if (this.fb) return this.fb.compile.apply(this.fb, arguments); }
  dispose() { this._disposed = true; if (this.fb) return this.fb.dispose(); try { this.device && this.device.destroy(); } catch (e) {} }
  setShadowQuality(q) { this.shadowQuality = q | 0; this._shadowRes = null; }
  getBackend() { return this.fb ? 'webgl' : 'webgpu'; }
  isWebGPU() { return !this.fb; }

  _resizeCanvas() {
    const w = Math.max(1, Math.round(this._w * this._pr)), h = Math.max(1, Math.round(this._h * this._pr));
    this.canvas.width = w; this.canvas.height = h;
    this.canvas.style.width = this._w + 'px'; this.canvas.style.height = this._h + 'px';
  }
  _pend(rt) {
    if (!rt) return this._pendCanvas;
    return rt.__szp || (rt.__szp = { color: true, depth: true });
  }

  /* ----- fall back to WebGL ----- */
  _fallback(why) {
    if (this.fb) return;
    console.warn('[webgpu] falling back to WebGL: ' + why);
    this.failReason = why;
    let fb;
    try {
      fb = new this.T.WebGLRenderer({ antialias: this.opts.antialias !== false });
      fb.setPixelRatio(this._pr); fb.setSize(this._w, this._h);
      fb.autoClear = this._autoClear;
    } catch (e) { console.error('[webgpu] WebGL fallback also failed', e); return; }
    const old = this.canvas;
    if (old.parentNode) old.parentNode.replaceChild(fb.domElement, old);
    this.backend = 'webgl'; this.fb = fb;
    if (this.opts.onFallback) try { this.opts.onFallback(why); } catch (e) {}
  }

  /* ----- device / static resources ----- */
  async _init() {
    if (!navigator.gpu) throw new Error('navigator.gpu missing');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('no GPU adapter');
    const device = await adapter.requestDevice();
    this.adapter = adapter; this.device = device; this.queue = device.queue;
    this._caps.maxTextureSize = device.limits.maxTextureDimension2D;
    device.lost.then(info => {
      this.lost = true;
      console.error('[webgpu] device lost (' + info.reason + ') t=' + (performance.now()/1000).toFixed(1) + ': ' + info.message);
      if (!this._disposed) this._fallback('device lost: ' + info.message);
    });
    device.addEventListener('uncapturederror', e => {
      this._errs++;
      if (this._errs <= 12) console.error('[webgpu] ' + (e.error && e.error.message));
      if (this._errs >= 25 && !this.fb) this._fallback('too many WebGPU validation errors');
    });
    if (this.opts.offscreen) { this.format = 'rgba8unorm'; }   /* test mode: render into a texture that can be read back */
    else {
      this.ctx = this.canvas.getContext('webgpu');
      if (!this.ctx) throw new Error('webgpu canvas context unavailable');
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.ctx.configure({ device, format: this.format, alphaMode: 'opaque' });
    }
    const G = GPUShaderStage, B = GPUBufferUsage;

    this.bglFrame = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: G.VERTEX | G.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 832 } },
      { binding: 1, visibility: G.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 2, visibility: G.FRAGMENT, sampler: { type: 'comparison' } }] });
    const te = n => ({ binding: n, visibility: G.FRAGMENT, texture: { sampleType: 'float' } });
    this.bglMat = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: G.VERTEX | G.FRAGMENT, buffer: { type: 'uniform' } },
      te(1), te(2), te(3), te(4), te(5), te(6),
      { binding: 7, visibility: G.FRAGMENT, sampler: { type: 'filtering' } }] });
    this.bglObj = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: G.VERTEX | G.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 256 } },
      { binding: 1, visibility: G.VERTEX, buffer: { type: 'read-only-storage' } }] });
    this.plLayout = device.createPipelineLayout({ bindGroupLayouts: [this.bglFrame, this.bglMat, this.bglObj] });

    this.frameBuf = device.createBuffer({ size: FRAME_STRIDE * 8, usage: B.UNIFORM | B.COPY_DST });
    this.frameF32 = new Float32Array(FRAME_STRIDE * 8 / 4);
    this._objCap = 2048; this._boneCap = 2048;
    this._objF32 = new Float32Array(this._objCap * OBJ_FLOATS);
    this._boneF32 = new Float32Array(this._boneCap * 16);
    this._makeArenaBuffers();

    this.cmpSampler = device.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    const mk1 = (rgba, fmt) => {
      const t = device.createTexture({ size: [1, 1], format: fmt || 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture: t }, new Uint8Array(rgba), { bytesPerRow: 4 }, [1, 1]);
      return t.createView();
    };
    this.dummyWhite = mk1([255, 255, 255, 255]);
    this.dummyBlack = mk1([0, 0, 0, 255]);
    this.dummyNormal = mk1([128, 128, 255, 255]);
    this.dummyShadow = device.createTexture({ size: [1, 1, 3], format: SHADOW_FMT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT }).createView({ dimension: '2d-array' });
    this.bgFrameNo = device.createBindGroup({ layout: this.bglFrame, entries: [
      { binding: 0, resource: { buffer: this.frameBuf, size: 832 } }, { binding: 1, resource: this.dummyShadow }, { binding: 2, resource: this.cmpSampler }] });

    const mkDummy = (arr) => { const b = device.createBuffer({ size: 16, usage: B.VERTEX | B.COPY_DST }); device.queue.writeBuffer(b, 0, arr); return b; };
    this.dummyN = mkDummy(new Float32Array([0, 1, 0, 0])); this.dummyUV = mkDummy(new Float32Array([0, 0, 0, 0]));

    this._blitSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this._blitPipes = {};
    this._dbg = /[?&]debug\b/.test(location.search);
    this.ready = true;
    if (this._resizeCanvas) this._resizeCanvas();
    console.log('[webgpu] ready t=' + (performance.now()/1000).toFixed(2) + ': ' + ((adapter.info && (adapter.info.description || adapter.info.vendor)) || 'adapter') + ', format ' + this.format + ', MSAA x' + this.msaa + ', shadows tier ' + this.shadowQuality);
  }

  _makeArenaBuffers() {
    const d = this.device, B = GPUBufferUsage;
    if (this.objBuf) this.objBuf.destroy();
    if (this.boneBuf) this.boneBuf.destroy();
    this.objBuf = d.createBuffer({ size: this._objCap * OBJ_STRIDE, usage: B.UNIFORM | B.COPY_DST });
    this.boneBuf = d.createBuffer({ size: this._boneCap * 64, usage: B.STORAGE | B.COPY_DST });
    this.bgObj = d.createBindGroup({ layout: this.bglObj, entries: [
      { binding: 0, resource: { buffer: this.objBuf, size: 256 } }, { binding: 1, resource: { buffer: this.boneBuf } }] });
  }
  _growObj(need) {
    let c = this._objCap; while (c < need) c *= 2;
    const nf = new Float32Array(c * OBJ_FLOATS); nf.set(this._objF32); this._objF32 = nf; this._objCap = c;
    this._makeArenaBuffers();
  }
  _growBone(need) {
    let c = this._boneCap; while (c < need) c *= 2;
    const nf = new Float32Array(c * 16); nf.set(this._boneF32); this._boneF32 = nf; this._boneCap = c;
    this._makeArenaBuffers();
  }

  _shader(code, label) {
    const m = this.device.createShaderModule({ code, label });
    if (this._dbg || !this._shaderChecked) {
      this._shaderChecked = true;
      m.getCompilationInfo().then(i => { for (const x of i.messages) if (x.type === 'error') console.error('[webgpu] WGSL ' + label + ' line ' + x.lineNum + ': ' + x.message); }).catch(() => {});
    }
    return m;
  }

  /* ----- samplers / textures ----- */
  _sampler(tex) {
    const T = tex || {};
    const wS = WRAP[T.wrapS] || 'clamp-to-edge', wT = WRAP[T.wrapT] || 'clamp-to-edge';
    const mag = T.magFilter === 1003 ? 'nearest' : 'linear';
    const mf = T.minFilter == null ? 1008 : T.minFilter;
    const min = (mf === 1003 || mf === 1004 || mf === 1005) ? 'nearest' : 'linear';
    const mip = (mf === 1004 || mf === 1007) ? 'nearest' : 'linear';
    const aniso = (mag === 'linear' && min === 'linear' && mip === 'linear') ? Math.max(1, Math.min(8, T.anisotropy || 1)) : 1;
    const key = [wS, wT, mag, min, mip, aniso].join();
    let s = this._samplers.get(key);
    if (!s) { s = this.device.createSampler({ addressModeU: wS, addressModeV: wT, magFilter: mag, minFilter: min, mipmapFilter: mip, maxAnisotropy: aniso }); this._samplers.set(key, s); }
    return s;
  }

  _mipPipe(fmt) {
    let p = this._blitPipes[fmt];
    if (p) return p;
    const mod = this._shader(WGSL_BLIT, 'blit');
    p = this._blitPipes[fmt] = this.device.createRenderPipeline({ layout: 'auto', vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } });
    return p;
  }
  _genMips(tex, fmt, levels) {
    const d = this.device, pipe = this._mipPipe(fmt), enc = d.createCommandEncoder();
    for (let l = 1; l < levels; l++) {
      const bg = d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
        { binding: 0, resource: tex.createView({ baseMipLevel: l - 1, mipLevelCount: 1 }) }, { binding: 1, resource: this._blitSampler }] });
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: tex.createView({ baseMipLevel: l, mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
    }
    d.queue.submit([enc.finish()]);
  }

  /* returns {view, id, rt} for a three Texture; null-safe */
  _tex(texture, dummy) {
    if (!texture) return dummy;
    const rt = this._rtTex.get(texture);
    if (rt) return rt;
    let g = this._texMap.get(texture);
    if (!g) {
      g = { tex: null, view: null, version: -1, id: ++this._uid, w: 0, h: 0, fmt: '' };
      this._texMap.set(texture, g);
      this._info.memory.textures++;
      texture.addEventListener('dispose', () => {
        if (g.tex) { try { g.tex.destroy(); } catch (e) {} }
        g.tex = null; this._texMap.delete(texture); this._info.memory.textures--;
      });
    }
    if (g.version !== texture.version || !g.tex) {
      if (!this._uploadTex(texture, g)) return dummy;
    }
    return g.view ? g : dummy;
  }
  _uploadTex(texture, g) {
    const img = texture.image;
    if (!img) return false;
    let w = img.naturalWidth || img.videoWidth || img.width, h = img.naturalHeight || img.videoHeight || img.height;
    if (img.complete === false || !w || !h) return false;
    const maxD = this._caps.maxTextureSize;
    if (w > maxD || h > maxD) { console.warn('[webgpu] texture too large (' + w + 'x' + h + ')'); return false; }
    const fmt = texture.encoding === 3001 ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const mf = texture.minFilter == null ? 1008 : texture.minFilter;
    const wantMips = texture.generateMipmaps !== false && (mf === 1004 || mf === 1005 || mf === 1007 || mf === 1008);
    const levels = wantMips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    if (!g.tex || g.w !== w || g.h !== h || g.fmt !== fmt || g.levels !== levels) {
      if (g.tex) { try { g.tex.destroy(); } catch (e) {} }
      g.tex = this.device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      g.view = g.tex.createView(); g.w = w; g.h = h; g.fmt = fmt; g.levels = levels; g.id = ++this._uid;
    }
    try {
      if (img.data && img.data.length) {   // DataTexture
        const px = img.data, rgba = new Uint8Array(w * h * 4);
        const ch = Math.round(px.length / (w * h));
        for (let i = 0; i < w * h; i++) { rgba[i * 4] = px[i * ch]; rgba[i * 4 + 1] = px[i * ch + (ch > 1 ? 1 : 0)]; rgba[i * 4 + 2] = px[i * ch + (ch > 2 ? 2 : 0)]; rgba[i * 4 + 3] = ch > 3 ? px[i * ch + 3] : 255; }
        this.queue.writeTexture({ texture: g.tex }, rgba, { bytesPerRow: w * 4 }, [w, h]);
      } else {
        this.queue.copyExternalImageToTexture({ source: img, flipY: !!texture.flipY }, { texture: g.tex, premultipliedAlpha: !!texture.premultiplyAlpha }, [w, h]);
      }
      if (levels > 1) this._genMips(g.tex, fmt, levels);
    } catch (e) { console.warn('[webgpu] texture upload failed: ' + e.message); g.version = texture.version; return false; }
    g.version = texture.version;
    return true;
  }

  /* ----- render targets (the scope lens) ----- */
  _rtGet(rt) {
    let g = rt.__szg;
    if (g && (g.w !== rt.width || g.h !== rt.height)) { g.color.destroy(); g.depth.destroy(); g = null; }
    if (!g) {
      const w = Math.max(1, rt.width | 0), h = Math.max(1, rt.height | 0), U = GPUTextureUsage;
      const color = this.device.createTexture({ size: [w, h], format: 'rgba8unorm', usage: U.RENDER_ATTACHMENT | U.TEXTURE_BINDING });
      const depth = this.device.createTexture({ size: [w, h], format: DEPTH_FMT, usage: U.RENDER_ATTACHMENT });
      g = rt.__szg = { w, h, color, depth, view: color.createView(), dview: depth.createView(), id: ++this._uid, isRT: true };
      this._rtTex.set(rt.texture, g);
    }
    return g;
  }
  registerTarget(rt) { if (this.ready && !this.fb) this._rtGet(rt); }

  /* ----- geometry ----- */
  _attrBuf(a, kind) {
    if (!a) return null;
    const ver = a.isInterleavedBufferAttribute ? a.data.version : a.version;
    let e = this._attrMap.get(a);
    if (e && e.ver === ver && e.kind === kind) return e.buf;
    let data;
    const direct = !a.isInterleavedBufferAttribute;
    if (kind === 'pos' || kind === 'nrm') data = (direct && a.array instanceof Float32Array && a.itemSize === 3 && !a.normalized) ? a.array : toF32(a, 3);
    else if (kind === 'uv') data = (direct && a.array instanceof Float32Array && a.itemSize === 2 && !a.normalized) ? a.array : toF32(a, 2);
    else if (kind === 'col') data = toF32(a, 4, 1);
    else if (kind === 'sidx') data = (direct && a.array instanceof Uint32Array && a.itemSize === 4) ? a.array : toU32x4(a);
    else data = toF32(a, 4);
    const bytes = Math.ceil(data.byteLength / 4) * 4;
    if (!e || !e.buf || e.buf.size < bytes) {
      if (e && e.buf) e.buf.destroy();
      const buf = this.device.createBuffer({ size: Math.max(16, bytes), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      e = { buf, ver, kind };
      this._attrMap.set(a, e);
    }
    this.queue.writeBuffer(e.buf, 0, data.buffer, data.byteOffset, data.byteLength);
    e.ver = ver; e.kind = kind;
    return e.buf;
  }
  _geo(geo) {
    let g = this._geoMap.get(geo);
    if (!g) {
      g = { ib: null, iver: -1, ifmt: 'uint16', icount: 0 };
      this._geoMap.set(geo, g);
      this._info.memory.geometries++;
      geo.addEventListener('dispose', () => {
        for (const k in geo.attributes) { const e = this._attrMap.get(geo.attributes[k]); if (e && e.buf) { e.buf.destroy(); this._attrMap.delete(geo.attributes[k]); } }
        if (g.ib) g.ib.destroy();
        this._geoMap.delete(geo); this._info.memory.geometries--;
      });
    }
    const ix = geo.index;
    if (ix && (g.iver !== ix.version || !g.ib)) {
      let arr = ix.array;
      if (arr instanceof Uint8Array) arr = Uint16Array.from(arr);
      g.ifmt = arr instanceof Uint32Array ? 'uint32' : 'uint16';
      if (g.ifmt === 'uint16' && (arr.length & 1)) { const p = new Uint16Array(arr.length + 1); p.set(arr); arr = p; }
      if (g.ib) g.ib.destroy();
      g.ib = this.device.createBuffer({ size: Math.max(4, arr.byteLength), usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      this.queue.writeBuffer(g.ib, 0, arr.buffer, arr.byteOffset, arr.byteLength);
      g.iver = ix.version;
    }
    return g;
  }

  /* ----- materials ----- */
  _matGPU(m) {
    let g = this._matMap.get(m);
    if (!g) {
      g = { ubo: this.device.createBuffer({ size: MAT_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        bg: null, sig: '', data: new Float32Array(MAT_FLOATS), last: new Float32Array(MAT_FLOATS), id: ++this._uid };
      this._matMap.set(m, g);
      m.addEventListener('dispose', () => { g.ubo.destroy(); this._matMap.delete(m); });
    }
    return g;
  }
  _matKind(m) {
    if (m.isMeshStandardMaterial) return K_STANDARD;
    if (m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshToonMaterial) return K_LAMBERT;
    if (m.isSpriteMaterial) return K_SPRITE;
    if (m.isLineBasicMaterial || m.isLineDashedMaterial) return K_LINE;
    if (m.isMeshBasicMaterial) return K_BASIC;
    return -1;
  }
  /* upload uniforms + (re)build the bind group. returns the material's GPU record */
  _prepMat(m, kind, rtflip) {
    const g = this._matGPU(m), d = g.data, T = this.T;
    const isStd = kind === K_STANDARD, lit = kind === K_LAMBERT || isStd;
    const tMap = this._tex(m.map, null);
    const tAlpha = this._tex(m.alphaMap, null);
    const tNrm = isStd ? this._tex(m.normalMap, null) : null;
    const tMR = isStd ? this._tex(m.roughnessMap || m.metalnessMap, null) : null;
    const tEm = lit ? this._tex(m.emissiveMap, null) : null;
    const tAO = isStd ? this._tex(m.aoMap, null) : null;
    g.has = { map: !!tMap, alpha: !!tAlpha, nrm: !!tNrm, mr: !!tMR, em: !!tEm, ao: !!tAO };
    const sig = [tMap && tMap.id, tAlpha && tAlpha.id, tNrm && tNrm.id, tMR && tMR.id, tEm && tEm.id, tAO && tAO.id, (tMap || tAlpha || tNrm || tEm || tMR || tAO || {}).id].join();
    if (sig !== g.sig || !g.bg) {
      const sm = this._sampler(m.map || m.normalMap || m.emissiveMap || m.alphaMap || m.roughnessMap || m.metalnessMap || m.aoMap);
      const v = (t, dd) => t ? t.view : dd;
      g.bg = this.device.createBindGroup({ layout: this.bglMat, entries: [
        { binding: 0, resource: { buffer: g.ubo } },
        { binding: 1, resource: v(tMap, this.dummyWhite) }, { binding: 2, resource: v(tAlpha, this.dummyWhite) },
        { binding: 3, resource: v(tNrm, this.dummyNormal) }, { binding: 4, resource: v(tMR, this.dummyWhite) },
        { binding: 5, resource: v(tEm, this.dummyWhite) }, { binding: 6, resource: v(tAO, this.dummyWhite) },
        { binding: 7, resource: sm }] });
      g.sig = sig;
    }
    const c = m.color || { r: 1, g: 1, b: 1 };
    d[0] = c.r; d[1] = c.g; d[2] = c.b; d[3] = m.opacity == null ? 1 : m.opacity;
    const e = m.emissive, ei = m.emissiveIntensity == null ? 1 : m.emissiveIntensity;
    d[4] = e ? e.r * ei : 0; d[5] = e ? e.g * ei : 0; d[6] = e ? e.b * ei : 0; d[7] = 1;
    d[8] = m.metalness == null ? 0 : m.metalness; d[9] = m.roughness == null ? 1 : m.roughness; d[10] = m.alphaTest || 0; d[11] = m.aoMapIntensity == null ? 1 : m.aoMapIntensity;
    const uvT = m.map || m.normalMap || m.roughnessMap || m.metalnessMap || m.alphaMap || m.emissiveMap || m.aoMap;
    let flip = false;
    if (uvT) {
      if (uvT.matrixAutoUpdate) uvT.updateMatrix();
      const me = uvT.matrix.elements;
      flip = !!(this._rtTex.get(uvT));
      if (!flip) { d[12] = me[0]; d[13] = me[3]; d[14] = me[6]; d[16] = me[1]; d[17] = me[4]; d[18] = me[7]; }
      else { d[12] = me[0]; d[13] = me[3]; d[14] = me[6]; d[16] = -me[1]; d[17] = -me[4]; d[18] = 1 - me[7]; }
    } else { d[12] = 1; d[13] = 0; d[14] = 0; d[16] = 0; d[17] = 1; d[18] = 0; }
    d[15] = 0; d[19] = 0;
    const ns = m.normalScale; d[20] = ns ? ns.x : 1; d[21] = ns ? ns.y : 1; d[22] = 1; d[23] = m.rotation || 0;
    let diff = false;
    for (let i = 0; i < MAT_FLOATS; i++) if (d[i] !== g.last[i]) { diff = true; break; }
    if (diff) { this.queue.writeBuffer(g.ubo, 0, d); g.last.set(d); }
    return g;
  }

  /* ----- pipelines ----- */
  _poIndex(m) {
    if (!m.polygonOffset) return 0;
    const k = m.polygonOffsetFactor + ',' + m.polygonOffsetUnits;
    let i = this._poTab.findIndex(x => x && x.k === k);
    if (i < 0) { if (this._poTab.length < 8) { this._poTab.push({ k, f: m.polygonOffsetFactor, u: m.polygonOffsetUnits }); i = this._poTab.length - 1; } else i = 7; }
    return i;
  }
  _key(m, kind, has, obj, geoN, geoUV, geoC, rtTarget, geoSkin) {
    let a = kind;
    if (has.map) a |= 8; if (has.alpha) a |= 16; if (has.nrm) a |= 32; if (has.mr) a |= 64; if (has.em) a |= 128; if (has.ao) a |= 256;
    if (m.vertexColors && geoC) a |= 512;
    if (m.fog !== false) a |= 1024;
    if (m.alphaTest > 0) a |= 2048;
    const bl = m.blending;
    a |= ((bl === 2 ? 2 : bl === 0 ? 0 : (m.transparent ? 1 : 0)) << 12);
    a |= ((m.side === 1 ? 1 : m.side === 2 ? 2 : 0) << 14);
    if (m.depthWrite !== false) a |= 65536;
    if (m.depthTest !== false) a |= 131072;
    a += this._poIndex(m) * 262144;
    if (obj.isSkinnedMesh && obj.skeleton && geoSkin) a += 2097152;
    if (geoN) a += 4194304;
    if (geoUV) a += 8388608;
    if (obj.isMesh && obj.matrixWorld.determinant() < 0) a += 16777216;
    if (this.msaa > 1 && !rtTarget) a += 33554432;
    if (rtTarget) a += 67108864;
    return a;
  }
  _specOf(a) {
    const kind = a & 7;
    const has = { map: !!(a & 8), alpha: !!(a & 16), nrm: !!(a & 32), mr: !!(a & 64), em: !!(a & 128), ao: !!(a & 256) };
    const lit = kind === K_LAMBERT || kind === K_STANDARD;
    const geoN = !!(a & 4194304), geoUV = !!(a & 8388608);
    return {
      kind, MAP: has.map, ALPHAMAP: has.alpha, NRM: has.nrm && lit && geoN, MR: has.mr, EM: has.em, AO: has.ao,
      VCOL: !!(a & 512), FOG: !!(a & 1024), AT: !!(a & 2048), side: (a >> 14) & 3,
      SKIN: !!(a & 2097152), N: lit && geoN, UV: (has.map || has.alpha || has.nrm || has.mr || has.em || has.ao),
      geoUV, blend: (a >> 12) & 3, dw: !!(a & 65536), dt: !!(a & 131072), po: (a >> 18) & 7,
      cw: !!(a & 16777216), ms: !!(a & 33554432), rt: !!(a & 67108864)
    };
  }
  _layoutFor(s) {
    const L = [], slots = [];
    L.push({ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }); slots.push('pos');
    let loc = 1;
    if (s.N) { L.push({ arrayStride: 12, attributes: [{ shaderLocation: loc++, offset: 0, format: 'float32x3' }] }); slots.push('nrm'); }
    if (s.UV) { L.push({ arrayStride: s.geoUV ? 8 : 16, stepMode: s.geoUV ? 'vertex' : 'instance', attributes: [{ shaderLocation: loc++, offset: 0, format: 'float32x2' }] }); slots.push(s.geoUV ? 'uv' : 'uvd'); }
    if (s.VCOL) { L.push({ arrayStride: 16, attributes: [{ shaderLocation: loc++, offset: 0, format: 'float32x4' }] }); slots.push('col'); }
    if (s.SKIN) {
      L.push({ arrayStride: 16, attributes: [{ shaderLocation: loc++, offset: 0, format: 'uint32x4' }] }); slots.push('sidx');
      L.push({ arrayStride: 16, attributes: [{ shaderLocation: loc++, offset: 0, format: 'float32x4' }] }); slots.push('swt');
    }
    return { L, slots };
  }
  _blendOf(b) {
    if (b === 1) return { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
    if (b === 2) return { color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } };
    return undefined;
  }
  _pipe(a, shadow) {
    const key = shadow ? 's' + a : a;
    let p = this._pipes.get(key);
    if (p) return p;
    const s = this._specOf(a), kind = s.kind, d = this.device;
    let code, label;
    if (shadow) { s.N = false; s.NRM = false; s.MAP = s.AT; s.UV = s.AT; s.VCOL = false; code = genShadow(s); label = 'shadow'; }
    else if (kind === K_SPRITE) { code = genSprite(s); label = 'sprite'; }
    else { code = genMesh(Object.assign({}, s, kind === K_LINE ? { kind: K_BASIC } : {})); label = 'mesh' + kind; }
    const skey = label + '|' + code.length + '|' + (shadow ? s.SKIN + ',' + s.AT : JSON.stringify([s.kind, s.MAP, s.ALPHAMAP, s.NRM, s.MR, s.EM, s.AO, s.VCOL, s.FOG, s.AT, s.side, s.SKIN, s.N, s.UV]));
    let mod = this._shaders.get(skey);
    if (!mod) { mod = this._shader(code, label); this._shaders.set(skey, mod); }
    const po = this._poTab[s.po];
    const tdesc = { format: s.rt ? 'rgba8unorm' : this.format };
    const bl = this._blendOf(s.blend); if (bl && !shadow) tdesc.blend = bl;
    let vertex, slots;
    if (kind === K_SPRITE && !shadow) { vertex = { module: mod, entryPoint: 'vs' }; slots = []; }
    else { const lay = this._layoutFor(s); vertex = { module: mod, entryPoint: 'vs', buffers: lay.L }; slots = lay.slots; }
    const desc = {
      layout: this.plLayout, vertex,
      primitive: { topology: kind === K_LINE && !shadow ? 'line-list' : 'triangle-list',
        cullMode: (kind === K_SPRITE || kind === K_LINE) ? 'none' : (s.side === 2 ? 'none' : s.side === 1 ? 'front' : 'back'),
        frontFace: s.cw ? 'cw' : 'ccw' },
      depthStencil: { format: shadow ? SHADOW_FMT : DEPTH_FMT, depthWriteEnabled: shadow ? true : (s.dw && s.dt),
        depthCompare: shadow ? 'less-equal' : (s.dt ? 'less-equal' : 'always'),
        depthBias: shadow ? 2 : (po ? Math.round(po.u * 2) : 0), depthBiasSlopeScale: shadow ? 2.5 : (po ? po.f : 0) },
      multisample: { count: (!shadow && s.ms) ? this.msaa : 1 }
    };
    if (!shadow || s.AT) desc.fragment = { module: mod, entryPoint: 'fs', targets: shadow ? [] : [tdesc] };
    p = { pipe: d.createRenderPipeline(desc), slots, kind, sprite: kind === K_SPRITE };
    this._pipes.set(key, p);
    return p;
  }
  _skyPipe(rt) {
    const key = 'sky' + (rt ? 'r' : this.msaa);
    let p = this._pipes.get(key);
    if (p) return p;
    const mod = this._shader(WGSL_SKY, 'sky');
    p = this.device.createRenderPipeline({ layout: this.plLayout, vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [{ format: rt ? 'rgba8unorm' : this.format }] },
      primitive: { topology: 'triangle-list' }, depthStencil: { format: DEPTH_FMT, depthWriteEnabled: false, depthCompare: 'always' },
      multisample: { count: rt ? 1 : this.msaa } });
    this._pipes.set(key, p);
    return p;
  }
  _defaultMat() {
    if (this._dm) return this._dm;
    const ubo = this.device.createBuffer({ size: MAT_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.queue.writeBuffer(ubo, 0, new Float32Array([1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 1, 0]));
    const v = this.dummyWhite;
    return this._dm = this.device.createBindGroup({ layout: this.bglMat, entries: [{ binding: 0, resource: { buffer: ubo } },
      { binding: 1, resource: v }, { binding: 2, resource: v }, { binding: 3, resource: this.dummyNormal }, { binding: 4, resource: v }, { binding: 5, resource: v }, { binding: 6, resource: v },
      { binding: 7, resource: this._sampler(null) }] });
  }

  /* ----- screen targets (MSAA colour + depth for the canvas) ----- */
  _screenTargets() {
    const w = this.canvas.width, h = this.canvas.height;
    let s = this._screen;
    if (s && s.w === w && s.h === h && s.ms === this.msaa) return s;
    if (s) { if (s.color) s.color.destroy(); s.depth.destroy(); }
    const U = GPUTextureUsage, d = this.device;
    s = { w, h, ms: this.msaa };
    if (this.msaa > 1) { s.color = d.createTexture({ size: [w, h], format: this.format, sampleCount: this.msaa, usage: U.RENDER_ATTACHMENT }); s.cview = s.color.createView(); }
    s.depth = d.createTexture({ size: [w, h], format: DEPTH_FMT, sampleCount: this.msaa > 1 ? this.msaa : 1, usage: U.RENDER_ATTACHMENT });
    s.dview = s.depth.createView();
    this._screen = s;
    return s;
  }
  _offTexture() {
    const w = this.canvas.width, h = this.canvas.height;
    if (!this._off || this._off.width !== w || this._off.height !== h) {
      if (this._off) this._off.destroy();
      this._off = this.device.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING });
    }
    return this._off;
  }
  async readPixels() {
    const t = this._off, w = t.width, h = t.height, bpr = Math.ceil(w * 4 / 256) * 256;
    const buf = this.device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: t }, { buffer: buf, bytesPerRow: bpr }, [w, h]);
    this.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buf.getMappedRange()), out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(src.subarray(y * bpr, y * bpr + w * 4), y * w * 4);
    buf.unmap(); buf.destroy();
    return { w, h, data: out };
  }
  _shadowTargets() {
    const q = Math.max(0, Math.min(3, this.shadowQuality)), tier = SHADOW_TIERS[q];
    if (!tier) return null;
    let s = this._shadowRes;
    if (s && s.q === q) return s;
    if (s) s.tex.destroy();
    const tex = this.device.createTexture({ size: [tier.size, tier.size, 3], format: SHADOW_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    s = { q, tier, tex, view: tex.createView({ dimension: '2d-array' }), layers: [0, 1, 2].map(i => tex.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 })) };
    s.bg = this.device.createBindGroup({ layout: this.bglFrame, entries: [
      { binding: 0, resource: { buffer: this.frameBuf, size: 832 } }, { binding: 1, resource: s.view }, { binding: 2, resource: this.cmpSampler }] });
    this._shadowRes = s;
    return s;
  }

  /* ==================================================================================================================
     render(scene, camera)
     ================================================================================================================== */
  render(scene, camera) {
    if (this.fb) return this.fb.render(scene, camera);
    if (!this.ready || this.lost) return;
    if (this.opts.offscreen && this._busy) return;
    const dbg = this._dbg && this._dbgN < 40;
    if (dbg) { this._dbgN = (this._dbgN || 0) + 1; this.device.pushErrorScope('validation'); this.device.pushErrorScope('internal'); this.device.pushErrorScope('out-of-memory'); }
    try { this._render(scene, camera); this._bad = 0; }
    catch (e) {
      console.error('[webgpu] render error', e);
      if (++this._bad >= 20) this._fallback('render errors: ' + e.message);
    }
    if (dbg) for (const k of ['out-of-memory', 'internal', 'validation']) this.device.popErrorScope().then(er => { if (er) console.error('[webgpu] ' + k + ' error: ' + er.message); });
  }

  _render(scene, camera) {
    const T = this.T, rtgt = this._target;
    const ud = scene.userData || {};
    const ctx = { id: ++this._ctxId, bones: 0, objs: 0 };
    this._info.render.calls = 0; this._info.render.triangles = 0; this._info.render.frame++;
    if (scene.autoUpdate !== false) scene.updateMatrixWorld();
    if (camera.parent === null) camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

    /* target */
    let colorView, resolveView = null, depthView, tw, th, ms = 1, isRT = !!rtgt;
    let newFrame = false;
    if (!rtgt) {
      const cur = this.opts.offscreen ? this._offTexture() : this.ctx.getCurrentTexture();
      newFrame = cur !== this._curTex || this._nf; this._curTex = cur; this._nf = false;
      const st = this._screenTargets();
      if (this.msaa > 1) { colorView = st.cview; resolveView = cur.createView(); } else colorView = cur.createView();
      depthView = st.dview; tw = st.w; th = st.h; ms = this.msaa;
    } else {
      const g = this._rtGet(rtgt);
      colorView = g.view; depthView = g.dview; tw = g.w; th = g.h;
    }
    const pend = this._pend(rtgt);
    const clearColor = this._autoClear || pend.color || newFrame, clearDepth = this._autoClear || pend.depth || newFrame;
    pend.color = false; pend.depth = false;

    /* collect */
    const frustum = this._frustum || (this._frustum = new T.Frustum());
    this._pm = this._pm || new T.Matrix4();
    this._pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(this._pm);
    const col = { opaque: [], trans: [], casters: [], lights: [], cam: camera, scene, frustum, ctx };
    this._walk(scene, col);
    const L = this._lightsOf(col.lights, scene, ud);

    /* shadows: the world scene computes cascades; the viewmodel and the scope lens reuse them */
    const sres = this._shadowTargets();
    let sh = null;
    const worldScene = !!ud.shadows, vmScene = !!ud.vmSync;
    if (sres && L.sun && worldScene && !rtgt) sh = this._cascades(camera, L.sunDir, sres.tier, col, sres);
    else if (sres && L.sun && worldScene && rtgt && this._lastShadow && this._lastShadow.q === sres.q) sh = this._lastShadow;
    else if (sres && vmScene && this._world && this._world.sh && this._world.sh.q === sres.q) sh = this._world.sh;
    const useShadow = !!sh;
    if (worldScene && !rtgt) this._world = { sunDir: L.sunDir ? L.sunDir.clone() : null, sh, camWorld: camera.matrixWorld.clone(), on: useShadow };
    if (sh && worldScene && !rtgt) this._lastShadow = sh;
    const look = this.look, enh = !!(this._world && this._world.on && (worldScene || vmScene));
    const kSun = enh ? look.sun : 1, kHemi = enh ? look.hemi : 1;

    /* viewmodel: take the sun direction and shadows from the world, expressed in this camera's space */
    let sunDirPass = L.sunDir, hemiDirPass = L.hemiDir, shadowMats = null, passFromWorld = null;
    if (vmScene && this._world && this._world.sunDir) {
      const rot = new T.Matrix4().extractRotation(camera.matrixWorld), inv = rot.clone().invert();
      sunDirPass = this._world.sunDir.clone().applyMatrix4(inv).normalize();
      hemiDirPass = new T.Vector3(0, 1, 0).applyMatrix4(inv).normalize();
      if (sh) { passFromWorld = this._world.camWorld; }
      L.hasSun = true;
      if (!L.sun) { L.sunCol = [0.8, 0.8, 0.8]; L.sun = true; }
    }

    /* frame uniforms */
    const f = this.frameF32;
    const fillFrame = (slot, vp, v, p, cw, shadowPass) => {
      const o = slot * (FRAME_STRIDE / 4);
      f.set(vp.elements, o); f.set(v.elements, o + 16); f.set(p.elements, o + 32); f.set(cw.elements, o + 48);
      const cp = this._v1.setFromMatrixPosition(cw);
      f[o + 64] = cp.x; f[o + 65] = cp.y; f[o + 66] = cp.z; f[o + 67] = 1;
      const fog = scene.fog;
      if (fog && !shadowPass) { f[o + 68] = fog.color.r; f[o + 69] = fog.color.g; f[o + 70] = fog.color.b; f[o + 71] = 1; f[o + 72] = fog.near; f[o + 73] = fog.far; }
      else { f[o + 68] = f[o + 69] = f[o + 70] = f[o + 71] = 0; f[o + 72] = 1; f[o + 73] = 2; }
      f[o + 74] = f[o + 75] = 0;
      const sd = sunDirPass || this._v2.set(0, 1, 0);
      f[o + 76] = sd.x; f[o + 77] = sd.y; f[o + 78] = sd.z; f[o + 79] = 0;
      const sc = L.sunCol || [0, 0, 0];
      f[o + 80] = sc[0] * kSun; f[o + 81] = sc[1] * kSun; f[o + 82] = sc[2] * kSun; f[o + 83] = L.sun ? 1 : 0;
      const hs = L.hemiSky, hg = L.hemiGnd, hd = hemiDirPass || this._v2.set(0, 1, 0);
      f[o + 84] = hs[0] * kHemi; f[o + 85] = hs[1] * kHemi; f[o + 86] = hs[2] * kHemi; f[o + 87] = 0;
      f[o + 88] = hg[0] * kHemi; f[o + 89] = hg[1] * kHemi; f[o + 90] = hg[2] * kHemi; f[o + 91] = 0;
      f[o + 92] = hd.x; f[o + 93] = hd.y; f[o + 94] = hd.z; f[o + 95] = 0;
      f[o + 96] = L.amb[0] * kHemi; f[o + 97] = L.amb[1] * kHemi; f[o + 98] = L.amb[2] * kHemi; f[o + 99] = 0;
      for (let i = 0; i < 4; i++) {
        const pl = L.points[i];
        if (pl) { f[o + 100 + i * 4] = pl.x; f[o + 101 + i * 4] = pl.y; f[o + 102 + i * 4] = pl.z; f[o + 103 + i * 4] = pl.dist; f[o + 116 + i * 4] = pl.c[0]; f[o + 117 + i * 4] = pl.c[1]; f[o + 118 + i * 4] = pl.c[2]; f[o + 119 + i * 4] = pl.decay; }
        else { for (let k = 0; k < 4; k++) { f[o + 100 + i * 4 + k] = 0; f[o + 116 + i * 4 + k] = 0; } }
      }
      f[o + 132] = L.points.length > 4 ? 4 : L.points.length;
      f[o + 133] = (!shadowPass && useShadow) ? 1 : 0;
      f[o + 134] = sh ? sh.n : 1; f[o + 135] = (performance.now() - this._t0) / 1000;
      if (sh) {
        f[o + 136] = sh.splits[0]; f[o + 137] = sh.splits[1]; f[o + 138] = sh.splits[2]; f[o + 139] = 0;
        f[o + 140] = 1 / sh.size; f[o + 141] = 2.2; f[o + 142] = 0.92; f[o + 143] = sh.rad;
        f[o + 144] = sh.texel[0]; f[o + 145] = sh.texel[1]; f[o + 146] = sh.texel[2]; f[o + 147] = 0;
        for (let i = 0; i < 3; i++) {
          const mm = sh.mats[Math.min(i, sh.n - 1)];
          if (passFromWorld) this._m1.multiplyMatrices(mm, passFromWorld); else this._m1.copy(mm);
          f.set(this._m1.elements, o + 148 + i * 16);
        }
      }
      f[o + 196] = look.exposure; f[o + 197] = look.spec; f[o + 198] = look.env; f[o + 199] = sh ? sh.taps : 8;
      const bg = scene.background;
      const hr = (bg && bg.isColor) ? bg : { r: 0.6, g: 0.7, b: 0.85 };
      f[o + 204] = hr.r; f[o + 205] = hr.g; f[o + 206] = hr.b; f[o + 207] = 1;
      f[o + 200] = Math.min(1, hr.r * 0.5 + 0.02); f[o + 201] = Math.min(1, hr.g * 0.68 + 0.05); f[o + 202] = Math.min(1, hr.b * 0.95 + 0.1); f[o + 203] = 1;
    };
    this._m1 = this._m1 || new T.Matrix4(); this._v1 = this._v1 || new T.Vector3(); this._v2 = this._v2 || new T.Vector3();
    const P = (this._P = this._P || new T.Matrix4()).multiplyMatrices(CLIPFIX(T), camera.projectionMatrix);
    const VP = (this._VP = this._VP || new T.Matrix4()).multiplyMatrices(P, camera.matrixWorldInverse);
    fillFrame(0, VP, camera.matrixWorldInverse, P, camera.matrixWorld, false);
    if (sh) {
      for (let i = 0; i < sh.n; i++) {
        const fo = (i + 1) * (FRAME_STRIDE / 4);
        // shadow frames only need viewProj (cascade matrix) – other fields are zero/irrelevant
        f.fill(0, fo, fo + FRAME_FLOATS);
        f.set(sh.mats[i].elements, fo);
        f.set(sh.mats[i].elements, fo + 16);
      }
    }

    /* draws: build pipeline/material/object info for every visible item */
    const objF = this._objF32;
    const doSlot = (o) => {
      if (o.__szc === ctx.id) return o.__szs;
      const slot = ctx.objs++;
      if (slot >= this._objCap) { this._growObj(slot + 1); }
      const a = this._objF32, b = slot * OBJ_FLOATS;
      a.set(o.matrixWorld.elements, b);
      const nm = (this._nm = this._nm || new T.Matrix3()).getNormalMatrix(o.matrixWorld).elements;
      a[b + 16] = nm[0]; a[b + 17] = nm[1]; a[b + 18] = nm[2]; a[b + 19] = 0;
      a[b + 20] = nm[3]; a[b + 21] = nm[4]; a[b + 22] = nm[5]; a[b + 23] = 0;
      a[b + 24] = nm[6]; a[b + 25] = nm[7]; a[b + 26] = nm[8]; a[b + 27] = 0;
      a[b + 28] = 0; a[b + 29] = o.isSprite ? o.center.x : 0; a[b + 30] = o.isSprite ? o.center.y : 0; a[b + 31] = 0;
      if (o.isSkinnedMesh && o.skeleton) {
        const sk = o.skeleton;
        if (sk.__szc !== ctx.id) {
          sk.update();
          const n = sk.bones.length;
          if (ctx.bones + n > this._boneCap) this._growBone(ctx.bones + n);
          this._boneF32.set(sk.boneMatrices.subarray(0, n * 16), ctx.bones * 16);
          sk.__szc = ctx.id; sk.__szo = ctx.bones; ctx.bones += n;
        }
        const a2 = this._objF32;
        a2[b + 28] = sk.__szo;
        a2.set(o.bindMatrix.elements, b + 32); a2.set(o.bindMatrixInverse.elements, b + 48);
      }
      o.__szc = ctx.id; o.__szs = slot;
      return slot;
    };

    const prepItem = (it, shadowPass) => {
      const m = it.m, o = it.o;
      const kind = it.kind;
      const mg = this._prepMat(m, kind);
      const slot = doSlot(o);
      let a, N = false, UV = false, C = false;
      if (kind === K_SPRITE) { a = this._key(m, kind, mg.has, o, false, true, false, isRT, false); }
      else {
        const at = it.geo.attributes; N = !!at.normal; UV = !!at.uv; C = !!at.color;
        a = this._key(m, kind, mg.has, o, N, UV, C, isRT, !!(it.geo.attributes.skinIndex && it.geo.attributes.skinWeight));
      }
      it.pipe = this._pipe(a, false); it.mg = mg; it.slot = slot; return it;
    };
    const prepShadow = (it) => {
      const m = it.m, o = it.o, kind = it.kind;
      const at = it.geo.attributes, at_ = m.alphaTest > 0 && !!m.map && !!at.uv;
      const mg = at_ ? this._prepMat(m, kind) : null;
      const slot = doSlot(o);
      // reuse the key builder: only SKIN, AT, side and uv presence matter for shadows
      let a = kind | (at_ ? 2048 | 8 : 0) | ((m.side === 2 ? 2 : m.side === 1 ? 1 : 0) << 14);
      if (o.isSkinnedMesh && o.skeleton && at.skinIndex && at.skinWeight) a += 2097152;
      if (at.uv) a += 8388608;
      if (o.matrixWorld.determinant() < 0) a += 16777216;
      return { it, mg, slot, pipe: this._pipe(a, true) };
    };

    const sortO = (x, y) => (x.ro - y.ro) || (x.z - y.z);
    const sortT = (x, y) => (x.ro - y.ro) || (y.z - x.z);
    col.opaque.sort(sortO); col.trans.sort(sortT);
    const drawsO = col.opaque.map(it => prepItem(it)), drawsT = col.trans.map(it => prepItem(it));
    let shadowDraws = null;
    if (sh) {
      shadowDraws = [];
      for (let ci = 0; ci < sh.n; ci++) {
        const cs = sh.cas[ci], list = [];
        for (const it of col.casters) {
          if (!it.always) {
            const r = it.wr, x = it.wx * cs.rx + it.wy * cs.ry + it.wz * cs.rz, y = it.wx * cs.ux + it.wy * cs.uy + it.wz * cs.uz;
            if (Math.abs(x - cs.cx) > cs.r + r || Math.abs(y - cs.cy) > cs.r + r) continue;
          }
          if (!it.sd) it.sd = prepShadow(it);
          list.push(it.sd);
        }
        shadowDraws.push(list);
      }
    }

    /* upload per-call data */
    const nObj = ctx.objs;
    if (nObj > 0) {
      // objects were written into this._objF32 as slots were handed out
      this.queue.writeBuffer(this.objBuf, 0, this._objF32.buffer, 0, nObj * OBJ_STRIDE);
    }
    if (ctx.bones > 0) this.queue.writeBuffer(this.boneBuf, 0, this._boneF32.buffer, 0, ctx.bones * 64);
    const nFrames = 1 + (sh ? sh.n : 0);
    this.queue.writeBuffer(this.frameBuf, 0, f.buffer, 0, nFrames * FRAME_STRIDE);

    /* encode */
    const enc = this.device.createCommandEncoder();
    if (sh && !rtgt && shadowDraws) {
      for (let ci = 0; ci < sh.n; ci++) {
        const pass = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: sres.layers[ci], depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
        pass.setBindGroup(0, this.bgFrameNo, [(ci + 1) * FRAME_STRIDE]);
        let lp = null, lm = null, lg = null;
        for (const d of shadowDraws[ci]) {
          const it = d.it;
          if (lp !== d.pipe) { pass.setPipeline(d.pipe.pipe); lp = d.pipe; }
          const mbg = d.mg ? d.mg.bg : this._defaultMat();
          if (lm !== mbg) { pass.setBindGroup(1, mbg); lm = mbg; }
          pass.setBindGroup(2, this.bgObj, [d.slot * OBJ_STRIDE]);
          this._drawGeo(pass, d.pipe, it, true);
        }
        pass.end();
      }
    }

    const cc = this._clearCol, bgc = scene.background;
    let cv = [cc[0], cc[1], cc[2], cc[3]];
    if (bgc && bgc.isColor) cv = [bgc.r, bgc.g, bgc.b, 1];
    const desc = { colorAttachments: [{ view: colorView, loadOp: clearColor ? 'clear' : 'load', storeOp: 'store', clearValue: cv }],
      depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: clearDepth ? 'clear' : 'load', depthStoreOp: 'store' } };
    if (resolveView) desc.colorAttachments[0].resolveTarget = resolveView;
    const pass = enc.beginRenderPass(desc);
    const frameBG = useShadow ? sres.bg : this.bgFrameNo;
    pass.setBindGroup(0, frameBG, [0]);
    if (clearColor && bgc && bgc.isColor && ud.sky !== false) {
      const sp = this._skyPipe(isRT);
      pass.setPipeline(sp); pass.setBindGroup(1, this._defaultMat()); pass.setBindGroup(2, this.bgObj, [0]); pass.draw(3);
    }
    let lp = null, lm = null, lg = null;
    const run = (list) => {
      for (const it of list) {
        const pp = it.pipe;
        if (lp !== pp) { pass.setPipeline(pp.pipe); lp = pp; lg = null; }
        if (lm !== it.mg.bg) { pass.setBindGroup(1, it.mg.bg); lm = it.mg.bg; }
        pass.setBindGroup(2, this.bgObj, [it.slot * OBJ_STRIDE]);
        this._drawGeo(pass, pp, it, false);
      }
    };
    run(drawsO); run(drawsT);
    pass.end();
    this.queue.submit([enc.finish()]);
    if (this.opts.offscreen) { this._busy = true; this.queue.onSubmittedWorkDone().then(() => { this._busy = false; }); }
    if (!rtgt) pend.color = pend.depth = false;
  }

  _drawGeo(pass, pp, it, shadow) {
    const o = it.o;
    if (pp.sprite) { pass.draw(6); this._info.render.calls++; this._info.render.triangles += 2; return; }
    const geo = it.geo, at = geo.attributes, gd = this._geo(geo);
    const slots = pp.slots;
    for (let i = 0; i < slots.length; i++) {
      const k = slots[i]; let b;
      if (k === 'pos') b = this._attrBuf(at.position, 'pos');
      else if (k === 'nrm') b = this._attrBuf(at.normal, 'nrm');
      else if (k === 'uv') b = this._attrBuf(at.uv, 'uv');
      else if (k === 'uvd') b = this.dummyUV;
      else if (k === 'col') b = this._attrBuf(at.color, 'col');
      else if (k === 'sidx') b = this._attrBuf(at.skinIndex, 'sidx');
      else b = this._attrBuf(at.skinWeight, 'swt');
      pass.setVertexBuffer(i, b);
    }
    const dr = geo.drawRange;
    let start = it.start, count = it.count;
    if (geo.index) {
      const total = geo.index.count;
      const s0 = Math.max(start, dr.start), e0 = Math.min(total, start + count, dr.start + dr.count);
      if (e0 <= s0) return;
      pass.setIndexBuffer(gd.ib, gd.ifmt);
      pass.drawIndexed(e0 - s0, 1, s0, 0, 0);
      if (!shadow) { this._info.render.calls++; this._info.render.triangles += (e0 - s0) / (pp.kind === K_LINE ? 2 : 3); }
    } else {
      const total = at.position.count;
      const s0 = Math.max(start, dr.start), e0 = Math.min(total, start + count, dr.start + dr.count);
      if (e0 <= s0) return;
      pass.draw(e0 - s0, 1, s0, 0);
      if (!shadow) { this._info.render.calls++; this._info.render.triangles += (e0 - s0) / (pp.kind === K_LINE ? 2 : 3); }
    }
  }

  /* ----- scene walk ----- */
  _walk(o, col) {
    if (o.visible === false) return;
    if (o.isLight) col.lights.push(o);
    else if ((o.isMesh || o.isLine || o.isSprite) && o.layers.test(col.cam.layers)) {
      /* three's WebGL renderer calls object.onBeforeRender(renderer, scene, camera, geometry, material, group) right before it draws an object, and the game uses it to
         set a matrix at the last moment (the sleeve tubes and balls on the first-person arms). Without this call those pieces stay unit-sized and white around the camera,
         which looked like being inside a dome. It has to run before the matrix is read in _addObj. */
      const f = o.onBeforeRender;
      if (f && f !== this.T.Object3D.prototype.onBeforeRender) { try { f.call(o, this, col.scene, col.cam, o.geometry, o.material, null); } catch (e) { if (!this._obrErr++) console.warn('[webgpu] onBeforeRender failed: ' + e.message); } }
      this._addObj(o, col);
    }
    const ch = o.children;
    for (let i = 0; i < ch.length; i++) this._walk(ch[i], col);
  }
  _addObj(o, col) {
    const T = this.T;
    if (o.isSprite) {
      const m = o.material;
      if (!m || m.visible === false) return;
      const wc = this._sv || (this._sv = new T.Vector3());
      wc.setFromMatrixPosition(o.matrixWorld);
      const sc = Math.max(o.matrixWorld.getMaxScaleOnAxis(), 0.0001);
      const sp = this._sphere || (this._sphere = new T.Sphere());
      sp.set(wc, sc * 0.75);
      if (o.frustumCulled !== false && !col.frustum.intersectsSphere(sp)) return;
      const it = { o, m, kind: K_SPRITE, geo: null, start: 0, count: 6, ro: o.renderOrder, z: this._depthOf(wc, col) };
      (m.transparent ? col.trans : col.opaque).push(it);
      return;
    }
    const geo = o.geometry;
    if (!geo || !geo.attributes || !geo.attributes.position) return;
    const isMesh = !!o.isMesh, isLine = !!o.isLine;
    const skinned = !!(o.isSkinnedMesh && o.skeleton && geo.attributes.skinIndex && geo.attributes.skinWeight);
    let bs = null;
    if (!skinned) {
      if (geo.boundingSphere === null) geo.computeBoundingSphere();
      bs = geo.boundingSphere;
      if (bs && !(bs.radius >= 0)) bs = null;
    }
    let inView = true, wx = 0, wy = 0, wz = 0, wr = 0;
    const tc = this._tmpc || (this._tmpc = new T.Vector3());
    if (bs) {
      tc.copy(bs.center).applyMatrix4(o.matrixWorld);
      wx = tc.x; wy = tc.y; wz = tc.z;
      wr = bs.radius * o.matrixWorld.getMaxScaleOnAxis();
      if (o.frustumCulled !== false) {
        const sp = this._sphere || (this._sphere = new T.Sphere());
        sp.set(tc, wr);
        inView = col.frustum.intersectsSphere(sp);
      }
    } else tc.setFromMatrixPosition(o.matrixWorld);
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const groups = Array.isArray(o.material) ? geo.groups : null;
    const idxCount = geo.index ? geo.index.count : geo.attributes.position.count;
    const z = this._depthOf(tc, col);
    const addOne = (m, start, count) => {
      if (!m || m.visible === false) return;
      const kind = this._matKind(m);
      if (kind < 0 || isLine !== (kind === K_LINE)) return;
      const it = { o, m, kind, geo, start, count, ro: o.renderOrder, z, sd: null, always: skinned, wx, wy, wz, wr };
      if (inView) (m.transparent ? col.trans : col.opaque).push(it);
      if (isMesh && (bs || skinned) && (!m.transparent || m.alphaTest > 0) && m.depthWrite !== false && m.fog !== false &&
          !(o.userData && o.userData.noShadow) && !(m.userData && m.userData.noShadow) && kind !== K_LINE) col.casters.push(it);
    };
    if (groups && groups.length) { for (const g of groups) addOne(mats[g.materialIndex], g.start, g.count); }
    else addOne(mats[0], 0, idxCount);
  }
  _depthOf(p, col) {
    const v = (this._dv = this._dv || new this.T.Vector3()).copy(p).applyMatrix4(this._pm);
    return v.z;
  }

  /* ----- lights ----- */
  _lightsOf(lights, scene, ud) {
    const T = this.T;
    const L = { hemiSky: [0, 0, 0], hemiGnd: [0, 0, 0], hemiDir: new T.Vector3(0, 1, 0), amb: [0, 0, 0], sun: false, sunDir: null, sunCol: null, points: [] };
    for (const l of lights) {
      const c = l.color, i = l.intensity == null ? 1 : l.intensity;
      if (l.isHemisphereLight) {
        const g = l.groundColor;
        L.hemiSky[0] += c.r * i; L.hemiSky[1] += c.g * i; L.hemiSky[2] += c.b * i;
        L.hemiGnd[0] += g.r * i; L.hemiGnd[1] += g.g * i; L.hemiGnd[2] += g.b * i;
        L.hemiDir.setFromMatrixPosition(l.matrixWorld); if (L.hemiDir.lengthSq() < 1e-8) L.hemiDir.set(0, 1, 0); L.hemiDir.normalize();
      } else if (l.isAmbientLight) {
        L.amb[0] += c.r * i; L.amb[1] += c.g * i; L.amb[2] += c.b * i;
      } else if (l.isDirectionalLight && !L.sun) {
        const p = new T.Vector3().setFromMatrixPosition(l.matrixWorld), t = new T.Vector3();
        if (l.target) t.setFromMatrixPosition(l.target.matrixWorld);
        L.sunDir = p.sub(t).normalize(); L.sunCol = [c.r * i, c.g * i, c.b * i]; L.sun = true;
      } else if (l.isPointLight && i > 0.0001) {
        const p = new T.Vector3().setFromMatrixPosition(l.matrixWorld);
        L.points.push({ x: p.x, y: p.y, z: p.z, dist: l.distance || 0, decay: l.decay == null ? 1 : l.decay, c: [c.r * i, c.g * i, c.b * i] });
      }
    }
    return L;
  }

  /* ----- cascaded shadow maps ----- */
  _cascades(cam, sunDir, tier, col, sres) {
    const T = this.T, n = tier.n;
    const near = Math.max(cam.near, 0.1), far = Math.min(cam.far, this.shadowDist);
    const splits = [far, far, far];
    const lam = 0.65;
    for (let i = 0; i < n; i++) {
      const p = (i + 1) / n, lg = near * Math.pow(far / near, p), un = near + (far - near) * p;
      splits[i] = lam * lg + (1 - lam) * un;
    }
    const fwd = sunDir.clone().negate();                       // direction light travels
    const upv = Math.abs(sunDir.y) > 0.99 ? new T.Vector3(1, 0, 0) : new T.Vector3(0, 1, 0);
    const right = new T.Vector3().crossVectors(upv, fwd).normalize();
    const up = new T.Vector3().crossVectors(fwd, right).normalize();
    const th = Math.tan(cam.fov * Math.PI / 360) / (cam.zoom || 1), asp = cam.aspect;
    const cas = [], mats = [], texel = [0, 0, 0];
    let prev = near;
    for (let i = 0; i < n; i++) {
      const f1 = splits[i], pts = [];
      for (const z of [prev, f1]) {
        const hh = z * th, hw = hh * asp;
        for (const sx of [-1, 1]) for (const sy of [-1, 1]) pts.push(new T.Vector3(sx * hw, sy * hh, -z).applyMatrix4(cam.matrixWorld));
      }
      const c = new T.Vector3(); pts.forEach(p => c.add(p)); c.multiplyScalar(1 / 8);
      let r = 0; pts.forEach(p => { r = Math.max(r, p.distanceTo(c)); });
      r = Math.ceil(r * 8) / 8;
      const tsz = 2 * r / tier.size;
      let cx = c.dot(right), cy = c.dot(up), cz = c.dot(fwd);
      cx = Math.floor(cx / tsz) * tsz; cy = Math.floor(cy / tsz) * tsz;
      const zn = cz - r - 260, zf = cz + r + 20, D = zf - zn;
      const m = new T.Matrix4().set(
        right.x / r, right.y / r, right.z / r, -cx / r,
        up.x / r, up.y / r, up.z / r, -cy / r,
        fwd.x / D, fwd.y / D, fwd.z / D, -zn / D,
        0, 0, 0, 1);
      mats.push(m); texel[i] = tsz;
      cas.push({ r, cx, cy, rx: right.x, ry: right.y, rz: right.z, ux: up.x, uy: up.y, uz: up.z });
      prev = f1;
    }
    return { n, q: sres.q, size: tier.size, taps: tier.taps, rad: tier.rad, splits, mats, texel, cas };
  }
}

function CLIPFIX(T) { return CLIPFIX.m || (CLIPFIX.m = new T.Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0.5, 0, 0, 0, 1)); }

window.SZGPU = {
  supported: !!navigator.gpu,
  create(T, opts) {
    opts = opts || {};
    if (!navigator.gpu || /[?&]gpu=0\b/.test(location.search)) {
      const r = new T.WebGLRenderer(opts);
      r.getBackend = () => 'webgl'; r.isWebGPU = () => false; r.setShadowQuality = () => {};
      return r;
    }
    if (/[?&]gpuoff\b/.test(location.search)) opts.offscreen = true;   /* test hook: render to a texture instead of the canvas */
    return new SZRenderer(T, opts);
  }
};
})();
