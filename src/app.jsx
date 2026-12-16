import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';

// Make the image wrap seamlessly: its last stretch is cross-faded over its start, so right edge flows into left.
function seamless(img, f) {
  const w = img.width, h = img.height, b = Math.round(w * f);
  if (b < 2) return img;
  const c = document.createElement('canvas'); c.width = w - b; c.height = h;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0, w - b, h, 0, 0, w - b, h);
  const o = document.createElement('canvas'); o.width = b; o.height = h;
  const og = o.getContext('2d');
  og.drawImage(img, w - b, 0, b, h, 0, 0, b, h);
  const gr = og.createLinearGradient(0, 0, b, 0);
  gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
  og.globalCompositeOperation = 'destination-in'; og.fillStyle = gr; og.fillRect(0, 0, b, h);
  g.drawImage(o, 0, 0);
  return c;
}

const LIGHT = { dir: new THREE.Vector3(0.6, 0.4, 0.7).normalize(), color: new THREE.Color('#fff1e0'), amb: 0.25, key: 2.6 };

// Trailing debounce: the UI updates instantly, the scene gets the value once dragging pauses.
function useDebounced(value, ms = 180) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

const srgb = (t) => { t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; t.needsUpdate = true; return t; };

// Equirect canvas: the whole picture once around, as a band of the given height; poles fade to dark.
function bandTexture(img, band) {
  const W = 4096, H = 2048, bh = Math.round(H * band), y0 = Math.round((H - bh) / 2);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  const strip = (sy, sh, dy, dh) => g.drawImage(img, 0, sy, img.width, sh, 0, dy, W, dh);
  const edge = Math.max(2, Math.round(img.height * 0.08));
  if (y0 > 0) {
    strip(0, edge, 0, y0); strip(img.height - edge, edge, y0 + bh, H - y0 - bh);
    const fade = (a, b) => { const gr = g.createLinearGradient(0, a, 0, b);
      gr.addColorStop(0, 'rgba(0,0,0,0.55)'); gr.addColorStop(1, 'rgba(0,0,0,0.97)');
      g.fillStyle = gr; g.fillRect(0, Math.min(a, b), W, Math.abs(b - a)); };
    fade(y0, 0); fade(y0 + bh, H);
  }
  strip(0, img.height, y0, bh);
  return srgb(new THREE.CanvasTexture(c));
}
const plainTexture = (img, wrap = THREE.ClampToEdgeWrapping) => {
  const t = new THREE.Texture(img); t.wrapS = t.wrapT = wrap; return srgb(t);
};
const useTex = (make, deps) => { const t = useMemo(make, deps); useEffect(() => () => t && t.dispose(), [t]); return t; };

// Build an indexed ribbon from a function f(i,j) -> [x,y,z], i along length (0..n), j across (0/1).
function ribbon(n, f) {
  const pos = [], uv = [], idx = [];
  for (let i = 0; i <= n; i++) for (let j = 0; j < 2; j++) { pos.push(...f(i / n, j)); uv.push(i / n, j); }
  for (let i = 0; i < n; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx); g.computeVertexNormals(); return g;
}

function Spin({ speed, children, tilt = 0 }) {
  const r = useRef();
  useFrame((_, dt) => { r.current.rotation.y += dt * speed; });
  return <group rotation={[0, 0, THREE.MathUtils.degToRad(tilt)]}><group ref={r}>{children}</group></group>;
}

/* 1 — Equator: the picture wrapped once around the globe at its native resolution.
   The image goes to the GPU as-is (no canvas resize); band height trims the sphere geometry, not the picture. */
function Equator({ img, p }) {
  const gl = useThree(st => st.gl);
  const tex = useTex(() => {
    const t = new THREE.Texture(img);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = gl.capabilities.getMaxAnisotropy(); t.needsUpdate = true;
    return t;
  }, [img, gl]);
  const len = Math.PI * p.a, start = (Math.PI - len) / 2;
  return <>
    <mesh><sphereGeometry args={[1, 256, 192, 0, Math.PI * 2, start, len]} />
      <meshStandardMaterial map={tex} bumpMap={tex} bumpScale={0.025} roughness={0.85} metalness={0.15}
        emissiveMap={tex} emissive="#ffffff" emissiveIntensity={p.b} side={THREE.DoubleSide} /></mesh>
    {p.a < 1 && <mesh scale={0.998}><sphereGeometry args={[1, 96, 96]} /><meshStandardMaterial color="#0d0806" roughness={1} /></mesh>}
  </>;
}

/* 2 — Peel: the strip wound pole to pole like an orange peel, unwinding and rewinding. */
function Peel({ img, p, anim }) {
  const tex = useTex(() => plainTexture(img), [img]);
  const N = 3000, turns = p.a;
  const geo = useMemo(() => {
    const w = Math.PI / (turns + 1);
    return ribbon(N, (t, j) => {
      const ph = w / 2 + t * (Math.PI - w) + (j ? 0.48 : -0.48) * w, th = t * turns * Math.PI * 2;
      return [Math.sin(ph) * Math.cos(th), Math.cos(ph), Math.sin(ph) * Math.sin(th)];
    });
  }, [turns]);
  useEffect(() => () => geo.dispose(), [geo]);
  useFrame(({ clock }) => {
    const k = anim ? 0.04 + 0.96 * (0.5 - 0.5 * Math.cos(clock.elapsedTime * 0.35)) : 1;
    geo.setDrawRange(0, Math.floor(k * N) * 6);
  });
  return <>
    <mesh geometry={geo}><meshStandardMaterial map={tex} side={THREE.DoubleSide} roughness={0.8} metalness={0.1} /></mesh>
    <mesh scale={0.97}><sphereGeometry args={[1, 64, 64]} /><meshStandardMaterial color="#0b0605" roughness={1} /></mesh>
  </>;
}

/* 3 — Möbius: the whole picture as one continuous twisted band — front becomes back. */
function Mobius({ img, p }) {
  const tex = useTex(() => plainTexture(img), [img]);
  const twists = p.a, w = (Math.PI * 2 / (img.width / img.height)) * p.b / 2;
  const geo = useMemo(() => ribbon(1200, (t, j) => {
    const u = t * Math.PI * 2, v = (j ? 1 : -1) * w, k = u * twists / 2;
    return [(1 + v * Math.cos(k)) * Math.cos(u), v * Math.sin(k), (1 + v * Math.cos(k)) * Math.sin(u)];
  }), [twists, w]);
  useEffect(() => () => geo.dispose(), [geo]);
  return <mesh geometry={geo}><meshStandardMaterial map={tex} side={THREE.DoubleSide} roughness={0.75} metalness={0.2} /></mesh>;
}

/* 4 — Kaleido: the picture folded into mirrored segments, drifting slowly across a sphere. */
function Kaleido({ img, p, anim }) {
  const tex = useTex(() => plainTexture(img, THREE.RepeatWrapping), [img]);
  const mat = useMemo(() => new THREE.ShaderMaterial({
    uniforms: { tex: { value: tex }, time: { value: 0 }, folds: { value: p.a }, rows: { value: p.b }, lDir: { value: new THREE.Vector3() }, lCol: { value: new THREE.Color() }, amb: { value: 0.25 } },
    vertexShader: `varying vec2 vUv; varying vec3 vN;
      void main(){ vUv = uv; vN = normalize(mat3(modelMatrix)*normal); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform sampler2D tex; uniform float time, folds, rows, amb; uniform vec3 lDir, lCol; varying vec2 vUv; varying vec3 vN;
      void main(){
        float row = floor(vUv.y*rows);
        float x = abs(fract(vUv.x*folds)-.5)*2.;
        float y = abs(fract(vUv.y*rows)-.5)*2.;
        vec2 s = vec2(fract(x*.22 + y*.05 + row*.137 + time*.012), y);
        vec3 c = texture2D(tex, s).rgb;
        vec3 l = vec3(amb) + lCol*max(dot(normalize(vN), lDir), 0.);
        gl_FragColor = vec4(c*l, 1.);
        #include <colorspace_fragment>
      }`,
  }), [tex]);
  useEffect(() => { mat.uniforms.folds.value = p.a; mat.uniforms.rows.value = p.b; }, [mat, p.a, p.b]);
  useFrame((_, dt) => {
    if (anim) mat.uniforms.time.value += dt;
    mat.uniforms.lDir.value.copy(LIGHT.dir); mat.uniforms.amb.value = LIGHT.amb;
    mat.uniforms.lCol.value.copy(LIGHT.color).multiplyScalar(LIGHT.key * 0.36);
  });
  useEffect(() => () => mat.dispose(), [mat]);
  return <mesh material={mat}><sphereGeometry args={[1, 192, 192]} /></mesh>;
}

/* 5 — Molten: the picture's own light and dark push the surface in and out, glowing from within. */
function Molten({ img, p, anim }) {
  const tex = useTex(() => bandTexture(img, 1), [img]);
  const m = useRef();
  useFrame(({ clock }) => {
    const s = anim ? 0.5 + 0.5 * Math.sin(clock.elapsedTime * 0.8) : 1;
    m.current.displacementScale = p.a * (0.3 + 0.7 * s);
    m.current.displacementBias = -m.current.displacementScale / 2;
    m.current.emissiveIntensity = p.b * (0.4 + 0.6 * s);
  });
  return <mesh><sphereGeometry args={[1, 384, 384]} />
    <meshStandardMaterial ref={m} map={tex} displacementMap={tex} emissiveMap={tex} emissive="#ff7a3a" roughness={0.6} metalness={0.3} /></mesh>;
}


/* Recorder: captures the 3D canvas (not the panel) to video, keeps takes, saves via the page's downloads capability. */
function useDownloads() {
  const [d, setD] = useState(null);
  useEffect(() => {
    let alive = true, tries = 0;
    const go = () => {
      if (window.claude && window.claude.use) window.claude.use('downloads').then(x => alive && setD(x)).catch(() => {});
      else if (tries++ < 12) setTimeout(go, 250);
      else if (alive) setD({ // Outside Claude (e.g. on Vercel): a normal browser download.
        save: async ({ filename, data }) => {
          const a = document.createElement('a'); a.href = URL.createObjectURL(data); a.download = filename;
          document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          return { status: 'saved' };
        } });
    };
    go(); return () => { alive = false; };
  }, []);
  return d;
}
const pickType = () => {
  if (typeof MediaRecorder === 'undefined') return null;
  const t = ['video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    .find(x => MediaRecorder.isTypeSupported(x));
  return t ? { mime: t, ext: t.startsWith('video/mp4') ? 'mp4' : 'webm' } : null;
};
const stamp = () => { const d = new Date(), z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };
const clock = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const ERR = { declined: 'Save cancelled.', rate_limited: 'Another save is open — try again in a moment.',
  host_unavailable: 'This app can’t save files — open the page in a browser to save.', too_large: 'That take is too large to save here.' };

function Recorder({ canvasRef, study }) {
  const downloads = useDownloads();
  const type = useMemo(pickType, []);
  const [rec, setRec] = useState(null);     // { mr, t0 }
  const [now, setNow] = useState(0);
  const [takes, setTakes] = useState([]);
  const [msg, setMsg] = useState('');
  const n = useRef(0);

  useEffect(() => { if (!rec) return; const i = setInterval(() => setNow(Date.now()), 200); return () => clearInterval(i); }, [rec]);
  useEffect(() => () => takes.forEach(t => URL.revokeObjectURL(t.url)), []); // eslint-disable-line

  const start = () => {
    const c = canvasRef.current; if (!c || !type) return;
    // Encoders need even dimensions (odd sizes scramble colour in MP4/H.264). Copy the 3D canvas
    // into a recording canvas cropped to a multiple of 16, centred, and record that.
    const w = Math.max(16, Math.floor(c.width / 16) * 16), h = Math.max(16, Math.floor(c.height / 16) * 16);
    const sx = Math.floor((c.width - w) / 2), sy = Math.floor((c.height - h) / 2);
    const rc = document.createElement('canvas'); rc.width = w; rc.height = h;
    const ctx = rc.getContext('2d', { alpha: false });
    let raf = 0; const pump = () => { ctx.drawImage(c, sx, sy, w, h, 0, 0, w, h); raf = requestAnimationFrame(pump); };
    pump();
    const stream = rc.captureStream(60), chunks = [];
    const mr = new MediaRecorder(stream, { mimeType: type.mime, videoBitsPerSecond: 20e6 });
    const t0 = Date.now(), name = study;
    mr.ondataavailable = e => e.data.size && chunks.push(e.data);
    mr.onstop = () => {
      cancelAnimationFrame(raf);
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(chunks, { type: type.mime.split(';')[0] });
      n.current += 1;
      setTakes(ts => [{ id: n.current, blob, url: URL.createObjectURL(blob), dur: Date.now() - t0,
        file: `copper-${name}-${stamp()}-take${n.current}.${type.ext}` }, ...ts]);
    };
    mr.start(250); setRec({ mr, t0 }); setNow(t0); setMsg('');
  };
  const stop = () => { if (rec) { rec.mr.stop(); setRec(null); } };
  const toggle = () => (rec ? stop() : start());
  useEffect(() => {
    const k = (e) => { if ((e.key === 'r' || e.key === 'R') && !e.repeat && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); toggle(); } };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });
  const save = async (t) => {
    try { await downloads.save({ filename: t.file, data: t.blob }); setMsg(`Saved take ${t.id}.`); }
    catch (e) { setMsg(ERR[e && e.code] || 'Saving isn’t available in this view.'); }
  };
  const del = (t) => { URL.revokeObjectURL(t.url); setTakes(ts => ts.filter(x => x !== t)); };

  if (!type) return <p className="note">Recording isn’t supported in this browser.</p>;
  return <div className="rec">
    <button className={'recbtn' + (rec ? ' on' : '')} onClick={toggle} aria-pressed={!!rec}>
      <i />{rec ? `Stop  ${clock(now - rec.t0)}` : 'Record'}<kbd>R</kbd>
    </button>
    {msg && <p className="note" role="status">{msg}</p>}
    {takes.length > 0 && <ul className="takes">
      {takes.map(t => <li key={t.id}>
        <video src={t.url} muted loop playsInline onMouseEnter={e => e.target.play()} onMouseLeave={e => e.target.pause()} />
        <span>Take {t.id}<small>{clock(t.dur)} · {(t.blob.size / 1048576).toFixed(1)} MB</small></span>
        {downloads && <button onClick={() => save(t)}>Save</button>}
        <button className="x" aria-label={`Delete take ${t.id}`} onClick={() => del(t)}>×</button>
      </li>)}
    </ul>}
    {takes.length > 0 && !downloads && <p className="note">Saving files isn’t available in this view.</p>}
  </div>;
}

/* Lighting: key light (directional sun or point lamp) with optional visible source, fill light, ambient. */
const LIGHT_PRESETS = {
  Studio:    { type: 'sun', az: 40, el: 25, dist: 4, key: 2.6, keyColor: '#fff1e0', fill: 0.35, fillColor: '#ff8a4c', amb: 0.25 },
  Sunset:    { type: 'sun', az: 80, el: 6, dist: 4, key: 3.2, keyColor: '#ff9a52', fill: 0.5, fillColor: '#5a6cff', amb: 0.12 },
  Rim:       { type: 'sun', az: 165, el: 15, dist: 4, key: 4.5, keyColor: '#ffffff', fill: 0.15, fillColor: '#ff8a4c', amb: 0.05 },
  Lantern:   { type: 'point', az: 25, el: 10, dist: 2.2, key: 6, keyColor: '#ffb36b', fill: 0.1, fillColor: '#3a4cff', amb: 0.05 },
  Moonlight: { type: 'sun', az: -50, el: 40, dist: 4, key: 1.4, keyColor: '#b8ccff', fill: 0.2, fillColor: '#ff8a4c', amb: 0.08 },
  Flat:      { type: 'sun', az: 0, el: 0, dist: 4, key: 1.2, keyColor: '#ffffff', fill: 0, fillColor: '#ffffff', amb: 1.1 },
};
const lightPos = (az, el, d) => {
  const a = THREE.MathUtils.degToRad(az), e = THREE.MathUtils.degToRad(el);
  return new THREE.Vector3(Math.sin(a) * Math.cos(e) * d, Math.sin(e) * d, Math.cos(a) * Math.cos(e) * d);
};
function Lights({ L }) {
  const key = useRef(), pt = useRef(), fill = useRef(), marker = useRef(), az = useRef(L.az);
  useEffect(() => { az.current = L.az; }, [L.az]);
  useFrame((_, dt) => {
    if (L.orbit) az.current += dt * L.orbit * 40;
    const d = L.type === 'point' ? L.dist : 4;
    const pos = lightPos(az.current, L.el, d);
    if (key.current) key.current.position.copy(pos);
    if (pt.current) pt.current.position.copy(pos);
    if (marker.current) marker.current.position.copy(pos);
    if (fill.current) fill.current.position.copy(pos).multiplyScalar(-1).setY(-pos.y * 0.5 - 1);
    LIGHT.dir.copy(pos).normalize(); LIGHT.color.set(L.keyColor); LIGHT.amb = L.amb; LIGHT.key = L.key;
  });
  return <>
    <ambientLight intensity={L.amb} />
    {L.type === 'sun'
      ? <directionalLight ref={key} intensity={L.key} color={L.keyColor} />
      : <pointLight ref={pt} intensity={L.key * L.dist * L.dist * 0.9} color={L.keyColor} decay={2} distance={0} />}
    <directionalLight ref={fill} intensity={L.fill} color={L.fillColor} />
    {L.show && <mesh ref={marker}>
      <sphereGeometry args={[L.type === 'point' ? 0.06 : 0.12, 24, 24]} />
      <meshBasicMaterial color={L.keyColor} toneMapped={false} />
    </mesh>}
  </>;
}

function Range({ label, v, set, min, max, step, fmt = (x) => x }) {
  return <label>{label} <span>{fmt(v)}</span>
    <input type="range" min={min} max={max} step={step} value={v} onChange={e => set(+e.target.value)} /></label>;
}
function LightPanel({ L, setL }) {
  const [open, setOpen] = useState(() => window.innerWidth > 700);
  const up = (k) => (v) => setL(o => ({ ...o, [k]: v }));
  return <div className={'panel lightpanel' + (open ? '' : ' closed')}>
    <button className="lphead" onClick={() => setOpen(o => !o)} aria-expanded={open}>
      <i style={{ background: L.keyColor }} />Light<b>{open ? '–' : '+'}</b></button>
    {open && <div>
      <div className="tabs presets">{Object.keys(LIGHT_PRESETS).map(n =>
        <button key={n} onClick={() => setL(o => ({ ...o, ...LIGHT_PRESETS[n] }))}>{n}</button>)}</div>
      <div className="seg" role="radiogroup" aria-label="Light source">
        {[['sun', 'Sun (far)'], ['point', 'Lamp (near)']].map(([k, t]) =>
          <button key={k} role="radio" aria-checked={L.type === k} onClick={() => up('type')(k)}>{t}</button>)}
      </div>
      <Range label="Direction" v={L.az} set={up('az')} min={-180} max={180} step={1} fmt={x => x + '°'} />
      <Range label="Height" v={L.el} set={up('el')} min={-80} max={80} step={1} fmt={x => x + '°'} />
      {L.type === 'point' && <Range label="Distance" v={L.dist} set={up('dist')} min={1.3} max={6} step={0.05} fmt={x => x.toFixed(2)} />}
      <div className="pair">
        <Range label="Key" v={L.key} set={up('key')} min={0} max={8} step={0.05} fmt={x => x.toFixed(2)} />
        <input type="color" aria-label="Key light colour" value={L.keyColor} onChange={e => up('keyColor')(e.target.value)} />
      </div>
      <div className="pair">
        <Range label="Fill" v={L.fill} set={up('fill')} min={0} max={3} step={0.05} fmt={x => x.toFixed(2)} />
        <input type="color" aria-label="Fill light colour" value={L.fillColor} onChange={e => up('fillColor')(e.target.value)} />
      </div>
      <Range label="Ambient" v={L.amb} set={up('amb')} min={0} max={1.5} step={0.01} fmt={x => x.toFixed(2)} />
      <Range label="Orbit light" v={L.orbit} set={up('orbit')} min={-2} max={2} step={0.05} fmt={x => x === 0 ? 'off' : x.toFixed(2)} />
      <label className="row"><input type="checkbox" checked={L.show} onChange={e => up('show')(e.target.checked)} /> Show light source</label>
    </div>}
  </div>;
}

/* Middle-button (wheel held) drag turns only the sphere; camera and lights stay put. */
function WheelGrab({ children }) {
  const g = useRef();
  const { gl, camera } = useThree();
  useEffect(() => {
    const el = gl.domElement;
    let drag = null;
    const right = new THREE.Vector3(), up = new THREE.Vector3(), q = new THREE.Quaternion();
    const down = (e) => {
      if (e.button !== 1) return;
      e.preventDefault(); e.stopPropagation();
      drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      el.setPointerCapture(e.pointerId); el.style.cursor = 'grabbing';
    };
    const move = (e) => {
      if (!drag || e.pointerId !== drag.id || !g.current) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
      right.setFromMatrixColumn(camera.matrixWorld, 0); up.setFromMatrixColumn(camera.matrixWorld, 1);
      g.current.quaternion.premultiply(q.setFromAxisAngle(up, dx * 0.008));
      g.current.quaternion.premultiply(q.setFromAxisAngle(right, dy * 0.008));
    };
    const end = (e) => { if (drag && e.pointerId === drag.id) { drag = null; el.style.cursor = ''; } };
    const noAuto = (e) => { if (e.button === 1) e.preventDefault(); };   // block browser autoscroll
    el.addEventListener('pointerdown', down, true);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    el.addEventListener('mousedown', noAuto); el.addEventListener('auxclick', noAuto);
    return () => {
      el.removeEventListener('pointerdown', down, true); el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end);
      el.removeEventListener('mousedown', noAuto); el.removeEventListener('auxclick', noAuto);
    };
  }, [gl, camera]);
  return <group ref={g}>{children}</group>;
}

const STUDIES = [
  { id: 'equator', name: 'Equator', C: Equator, note: 'Your picture wrapped once around the globe at full resolution, left edge meeting right.',
    a: ['Band height', 0.05, 1, 0.01, 1, (v) => Math.round(v * 100) + '%', true], b: ['Glow', 0, 2, 0.05, 0, (v) => v.toFixed(2)] },
  { id: 'peel', name: 'Peel', C: Peel, note: 'The strip wound pole to pole like an orange peel, unwinding and rewinding.',
    a: ['Coils', 2, 12, 1, 4, String, true] },
  { id: 'mobius', name: 'Möbius', C: Mobius, note: 'One continuous twisted band: the picture runs its full length and returns on the other face.',
    a: ['Half-twists', 1, 7, 2, 1, String, true], b: ['Ribbon width', 1, 6, 0.1, 2.5, (v) => v.toFixed(1) + '×', true] },
  { id: 'kaleido', name: 'Kaleido', C: Kaleido, note: 'The picture folded into mirrored segments, drifting slowly across the sphere.',
    a: ['Folds', 2, 24, 1, 8, String], b: ['Rows', 1, 12, 1, 5, String] },
  { id: 'molten', name: 'Molten', C: Molten, note: 'Light and dark in the picture push the surface in and out, glowing from within.',
    a: ['Relief', 0, 0.5, 0.01, 0.18, (v) => v.toFixed(2)], b: ['Glow', 0, 2, 0.05, 0.6, (v) => v.toFixed(2)] },
];

function Slider({ def, value, set, pending }) {
  const [label, min, max, step, , fmt] = def;
  return <label>{label} <span className={pending ? 'pending' : ''}>{fmt(value)}</span>
    <input type="range" min={min} max={max} step={step} value={value} onChange={e => set(+e.target.value)} /></label>;
}

function App() {
  const [imgs, setImgs] = useState({});
  const [id, setId] = useState('peel');
  const [vals, setVals] = useState(() => Object.fromEntries(STUDIES.map(s => [s.id, { a: s.a[4], b: s.b ? s.b[4] : 0 }])));
  const [speed, setSpeed] = useState(0.2);
  const [anim, setAnim] = useState(true);
  const [blend, setBlend] = useState(0.15);
  const [L, setL] = useState({ ...LIGHT_PRESETS.Studio, orbit: 0, show: true });
  const img = imgs[id] || imgs.default;
  const blendD = useDebounced(blend);
  const src = useMemo(() => img && seamless(img, blendD), [img, blendD]);
  const canvasRef = useRef(null);
  const load = (key, url) => { const i = new Image(); i.onload = () => setImgs(o => ({ ...o, [key]: i })); i.src = url; };
  useEffect(() => { load('default', 'texture.jpg'); load('equator', 'equator.jpg'); }, []);
  const valsD = useDebounced(vals);
  const s = STUDIES.find(x => x.id === id), p = vals[id], pd = valsD[id];
  const scene = { a: s.a[6] ? pd.a : p.a, b: s.b && s.b[6] ? pd.b : p.b };
  const setP = (k) => (v) => setVals(o => ({ ...o, [id]: { ...o[id], [k]: v } }));

  return <>
    <Canvas gl={{ preserveDrawingBuffer: true }} onCreated={({ gl }) => { canvasRef.current = gl.domElement; }} camera={{ position: [0, 0.6, 3.4], fov: 45 }} dpr={[1, 2]}>
      <color attach="background" args={['#000000']} />
      <Lights L={L} />
      <WheelGrab>{src && <Spin speed={speed} tilt={s.tilt || 0}>
        <s.C key={id} img={src} p={scene} anim={anim} speed={speed} /></Spin>}</WheelGrab>
      <OrbitControls enablePan={false} mouseButtons={{ LEFT: THREE.MOUSE.ROTATE, MIDDLE: null, RIGHT: null }} minDistance={1.4} maxDistance={9} />
    </Canvas>
    <LightPanel L={L} setL={setL} />
    <div className="panel">
      <div className="tabs" role="tablist">
        {STUDIES.map(x => <button key={x.id} role="tab" aria-selected={x.id === id} onClick={() => setId(x.id)}>{x.name}</button>)}
      </div>
      <p className="note">{s.note}</p>
      <p className="hint">Drag to orbit · hold the wheel and drag to turn the sphere · scroll to zoom</p>
      <Slider def={s.a} value={p.a} set={setP('a')} pending={s.a[6] && p.a !== pd.a} />
      {s.b && <Slider def={s.b} value={p.b} set={setP('b')} pending={s.b[6] && p.b !== pd.b} />}
      <label>Edge blend <span className={blend !== blendD ? 'pending' : ''}>{Math.round(blend * 100)}%</span>
        <input type="range" min="0" max="0.4" step="0.01" value={blend} onChange={e => setBlend(+e.target.value)} /></label>
      <label>Spin <span>{speed.toFixed(2)}</span>
        <input type="range" min="0" max="1.5" step="0.01" value={speed} onChange={e => setSpeed(+e.target.value)} /></label>
      <label className="row"><input type="checkbox" checked={anim} onChange={e => setAnim(e.target.checked)} /> Animate</label>
      <Recorder canvasRef={canvasRef} study={id} />
      <label className="file">Use another image for {s.name}<input type="file" accept="image/*"
        onChange={e => { const f = e.target.files[0]; if (f) load(id, URL.createObjectURL(f)); }} /></label>
    </div>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
