/* =====================================================================================================================
   Strike Zone: KTX2 / Basis texture support for .glb files
   ---------------------------------------------------------------------------------------------------------------------
   A map squeezed with gltf-transform / gltf.report (the "KTX2" or "Basis" texture option) stores its pictures as .ktx2
   (extension KHR_texture_basisu). Three.js r128's GLTFLoader can only read those when a KTX2Loader is attached, and the
   game never had one, so the loader threw "setKTX2Loader must be called before loading KTX2 textures" and the map (and
   with it the match) failed to load.

   This file fixes it for every place the game loads a .glb, without touching the renderer (WebGL or WebGPU):
     1. Before GLTFLoader.parse() runs, the file is checked for KHR_texture_basisu.
     2. Each .ktx2 picture is turned into a normal picture with the Basis transcoder (same files three.js ships, loaded
        from the same jsDelivr path the game already uses for the Draco decoder).
     3. The .glb's JSON is rewritten so those textures point at the plain picture, and the file is handed to the normal
        loader. Everything after that (colour fix, texture shrinking, WebGPU upload) sees an ordinary texture.
   If the transcoder cannot be loaded (offline, blocked), the map still loads with a plain grey texture and a warning in
   the console, instead of failing.
   Files without KHR_texture_basisu are passed straight through, untouched.
   ===================================================================================================================== */
(function () {
'use strict';
const T = window.THREE;
if (!T || !T.GLTFLoader || T.GLTFLoader.prototype.__szKtx2) return;

const BASE = 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/libs/basis/';
const RGBA32 = 13;                       // Basis transcoder target: plain 8-bit RGBA
const MAGIC_GLTF = 0x46546C67, CHUNK_JSON = 0x4E4F534A;
const CAP = (window.matchMedia && matchMedia('(pointer:coarse)').matches) ? 1024 : 2048;   // biggest side we keep
const EXT = 'KHR_texture_basisu';

const SZK = window.SZKTX2 = { lastError: '', transcoded: 0, fallback: 0 };

/* ---------- Basis transcoder (loaded once, only when a file needs it) ---------- */
let tPromise = null;
function loadScript(src) {
  return new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => no(new Error('could not load ' + src));
    document.head.appendChild(s);
  });
}
function transcoder() {
  if (tPromise) return tPromise;
  tPromise = (async () => {
    const [wasm] = await Promise.all([
      fetch(BASE + 'basis_transcoder.wasm').then(r => { if (!r.ok) throw new Error('basis_transcoder.wasm HTTP ' + r.status); return r.arrayBuffer(); }),
      typeof window.BASIS === 'function' ? 0 : loadScript(BASE + 'basis_transcoder.js')
    ]);
    if (typeof window.BASIS !== 'function') throw new Error('Basis transcoder script did not start');
    /* the module object has its own .then(), so it is never passed to resolve() directly (that would loop forever) */
    const box = await new Promise((ok, no) => {
      try { window.BASIS({ wasmBinary: wasm }).then(m => { try { m.initializeBasis(); ok({ m }); } catch (e) { no(e); } }); }
      catch (e) { no(e); }
    });
    return box.m;
  })();
  tPromise.catch(() => { tPromise = null; });            // allow a retry on the next file
  return tPromise;
}

/* one .ktx2 picture -> PNG Blob */
async function ktx2ToPng(bytes) {
  const B = await transcoder();
  const f = new B.KTX2File(bytes);
  try {
    if (!f.isValid()) throw new Error('not a valid .ktx2 picture');
    const levels = f.getLevels();
    if (!f.getWidth() || !f.getHeight() || !levels) throw new Error('empty .ktx2 picture');
    if (!f.startTranscoding()) throw new Error('Basis startTranscoding failed');
    /* use a smaller mip level when the base picture is huge (saves memory; the game shrinks big textures anyway) */
    let lv = 0, info = f.getImageLevelInfo(0, 0, 0);
    while (lv < levels - 1 && Math.max(info.origWidth, info.origHeight) > CAP) { lv++; info = f.getImageLevelInfo(lv, 0, 0); }
    const w = info.origWidth, h = info.origHeight;
    const dst = new Uint8Array(f.getImageTranscodedSizeInBytes(lv, 0, 0, RGBA32));
    if (dst.length < w * h * 4) throw new Error('unexpected transcoded size');
    if (!f.transcodeImage(dst, lv, 0, 0, RGBA32, 0, -1, -1)) throw new Error('Basis transcodeImage failed');
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(dst.buffer, 0, w * h * 4), w, h), 0, 0);
    return await new Promise((ok, no) => cv.toBlob(b => b ? ok(b) : no(new Error('could not encode PNG')), 'image/png'));
  } finally {
    try { f.close(); } catch (e) {}
    try { f.delete(); } catch (e) {}
  }
}

/* a 4x4 grey picture used when a texture cannot be transcoded, so the map still loads */
let greyUrl = '';
function grey() {
  if (greyUrl) return greyUrl;
  const c = document.createElement('canvas'); c.width = c.height = 4;
  const x = c.getContext('2d'); x.fillStyle = '#a0a0a0'; x.fillRect(0, 0, 4, 4);
  return (greyUrl = c.toDataURL('image/png'));
}

/* ---------- read a .glb header: returns {json, jsonLen, binStart, binLen} or null ---------- */
function peek(data) {
  if (!(data instanceof ArrayBuffer) || data.byteLength < 28) return null;
  const dv = new DataView(data);
  if (dv.getUint32(0, true) !== MAGIC_GLTF) return null;
  const jl = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== CHUNK_JSON || 20 + jl > data.byteLength) return null;
  const j = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, jl)));
  const used = (j.extensionsUsed || []).concat(j.extensionsRequired || []);
  if (used.indexOf(EXT) < 0) return null;
  let binStart = -1, binLen = 0;
  const at = 20 + jl;
  if (at + 8 <= data.byteLength) { binLen = dv.getUint32(at, true); binStart = at + 8; if (binStart + binLen > data.byteLength) binLen = data.byteLength - binStart; }
  return { j, jl, binStart, binLen };
}

/* bytes of glTF image #i (from the .glb's own binary part, or a data: URI) */
async function imageBytes(data, info, i) {
  const im = info.j.images[i];
  if (!im) throw new Error('missing image ' + i);
  if (im.bufferView !== undefined) {
    const bv = info.j.bufferViews[im.bufferView];
    if (!bv || bv.buffer !== 0 || info.binStart < 0) throw new Error('image data is not inside the .glb');
    return new Uint8Array(data, info.binStart + (bv.byteOffset || 0), bv.byteLength);
  }
  if (im.uri && /^data:/i.test(im.uri)) return new Uint8Array(await (await fetch(im.uri)).arrayBuffer());
  throw new Error('.ktx2 picture is a separate file (only pictures packed inside the .glb are supported)');
}

/* returns {buf, urls}: a .glb with the KTX2 textures swapped for plain pictures */
async function convert(data, info) {
  const j = info.j, urls = [], done = new Map();
  const imgs = new Set();
  (j.textures || []).forEach(t => { const e = t.extensions && t.extensions[EXT]; if (e && e.source !== undefined) imgs.add(e.source); });
  for (const i of imgs) {
    let url;
    try {
      const png = await ktx2ToPng(await imageBytes(data, info, i));
      url = URL.createObjectURL(png); urls.push(url); SZK.transcoded++;
    } catch (e) {
      SZK.lastError = e && e.message || String(e); SZK.fallback++;
      console.warn('[ktx2] texture ' + i + ' could not be converted (' + SZK.lastError + '). The map will be drawn with a plain grey texture.');
      url = grey();
    }
    done.set(i, url);
  }
  /* point every KTX2 texture at its plain picture, then drop the extension so the loader never asks for a KTX2Loader */
  done.forEach((url, i) => { j.images[i] = { name: (j.images[i] && j.images[i].name) || ('image' + i), mimeType: 'image/png', uri: url }; });
  (j.textures || []).forEach(t => {
    const e = t.extensions && t.extensions[EXT];
    if (!e) return;
    if (e.source !== undefined) t.source = e.source;
    delete t.extensions[EXT];
    if (!Object.keys(t.extensions).length) delete t.extensions;
  });
  ['extensionsUsed', 'extensionsRequired'].forEach(k => {
    if (!j[k]) return;
    j[k] = j[k].filter(n => n !== EXT);
    if (!j[k].length) delete j[k];
  });
  /* rebuild the .glb: new JSON chunk (padded with spaces to 4 bytes) followed by the untouched rest of the file */
  let js = new TextEncoder().encode(JSON.stringify(j));
  const pad = (4 - js.length % 4) % 4;
  if (pad) { const p = new Uint8Array(js.length + pad); p.set(js); p.fill(0x20, js.length); js = p; }
  const rest = new Uint8Array(data, 20 + info.jl);
  const out = new Uint8Array(20 + js.length + rest.length), dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC_GLTF, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, js.length, true); dv.setUint32(16, CHUNK_JSON, true);
  out.set(js, 20); out.set(rest, 20 + js.length);
  return { buf: out.buffer, urls };
}
SZK._convert = convert; SZK._peek = peek;

/* ---------- hook into GLTFLoader (load() and parse() both end up here) ---------- */
const P = T.GLTFLoader.prototype, orig = P.parse;
P.__szKtx2 = 1;
P.parse = function (data, path, onLoad, onError) {
  let info = null;
  try { info = peek(data); } catch (e) { info = null; }
  if (!info) return orig.call(this, data, path, onLoad, onError);
  const self = this;
  convert(data, info).then(r => {
    const free = () => r.urls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
    orig.call(self, r.buf, path, g => { free(); if (onLoad) onLoad(g); }, e => { free(); if (onError) onError(e); });
  }).catch(e => {
    SZK.lastError = e && e.message || String(e);
    console.error('[ktx2] could not prepare the model', e);
    if (onError) onError(e);
  });
};
})();
