// Valu Dash 3D house: built from the Home Map (rooms + device positions).
// Orbit around the house, or Walk through it at eye level. Tap a device to control it.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const W = 22, D = 14, WALL = 2.6, EYE = 1.6;          // house footprint (m) for the 100% x 100% plan
const PRESET = { sunrise: '#f0a35e', mint: '#5fc9a8', dusk: '#8f7be8', ocean: '#4f9bd9', rose: '#e07a9a', sand: '#d8b98a', forest: '#5f9e6e', slate: '#8a93a6' };
const TYPE_ICON_COLOR = { light: '#FFC861', plug: '#4FD1C5', switch: '#4FD1C5', lock: '#7CD992', thermostat: '#FF8A3D', fan: '#5B9BFF', tv: '#B07CFF', speaker: '#5B9BFF', camera: '#FF5C7A', blind: '#D8B98A', sensor: '#8A93A6' };

let st = null;

function roomColor(r) {
  const bg = r.bg || {};
  return bg.color || bg.accent || PRESET[bg.preset] || '#9aa3b5';
}
function toWorld(px, py) { return new THREE.Vector3(px / 100 * W - W / 2, 0, py / 100 * D - D / 2); }

function labelSprite(text, sub) {
  const c = document.createElement('canvas'), g = c.getContext('2d'), s = 2;
  c.width = 512 * s; c.height = 128 * s;
  g.scale(s, s);
  g.fillStyle = 'rgba(12,14,20,.72)';
  const r = 26; g.beginPath(); g.roundRect ? g.roundRect(8, 16, 496, 96, r) : g.rect(8, 16, 496, 96); g.fill();
  g.fillStyle = '#fff'; g.font = '600 40px -apple-system,Segoe UI,Roboto,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 256, sub ? 52 : 64);
  if (sub) { g.fillStyle = 'rgba(255,255,255,.7)'; g.font = '500 26px -apple-system,Segoe UI,Roboto,sans-serif'; g.fillText(sub, 256, 90); }
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(3.2, 0.8, 1); sp.renderOrder = 10;
  return sp;
}
function floorTexture(hex) {
  const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d');
  g.fillStyle = hex; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 16; i++) { g.fillStyle = `rgba(0,0,0,${0.03 + (i % 3) * 0.02})`; g.fillRect(0, i * 16, 256, 1); g.fillStyle = `rgba(255,255,255,${0.025 * (i % 2)})`; g.fillRect((i * 53) % 256, i * 16, 1, 16); }
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; return t;
}

async function loadScan(scan, scene, model) {
  const url = 'api/house/model?v=' + (scan.at || 0), ext = scan.ext;
  try {
    let obj;
    if (ext === 'glb' || ext === 'gltf') { const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js'); obj = (await new GLTFLoader().loadAsync(url)).scene; }
    else if (ext === 'obj') { const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js'); obj = await new OBJLoader().loadAsync(url); }
    else if (ext === 'usdz') { const { USDZLoader } = await import('three/addons/loaders/USDZLoader.js'); obj = await new USDZLoader().loadAsync(url); }
    else { const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js'); const g = await new PLYLoader().loadAsync(url); g.computeVertexNormals(); obj = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: g.hasAttribute('color'), color: g.hasAttribute('color') ? '#ffffff' : '#d8d2c8' })); }
    // fit the scan to the Home Map footprint, sitting on the ground
    const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new THREE.Vector3()), ctr = box.getCenter(new THREE.Vector3());
    const k = Math.min(W / Math.max(size.x, 0.01), D / Math.max(size.z, 0.01)) * (scan.scale || 1);
    const holder = new THREE.Group(); obj.position.set(-ctr.x, -box.min.y, -ctr.z); holder.add(obj); holder.scale.setScalar(k); holder.rotation.y = (scan.turn || 0) * Math.PI / 180;
    obj.traverse((m) => { if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
    scene.add(holder);
    if (scan.hideWalls !== false) model.grp.children.forEach((c) => { if (c.isMesh && !c.userData.floor && !c.userData.dev) c.visible = false; });
  } catch (e) { console.warn('3D scan could not be loaded', e); }
}
function build(data) {
  const grp = new THREE.Group();
  // ground + slab
  const ground = new THREE.Mesh(new THREE.CircleGeometry(40, 64), new THREE.MeshStandardMaterial({ color: '#1b2a1f', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.06; ground.receiveShadow = true; ground.userData.floor = true; grp.add(ground);
  const slab = new THREE.Mesh(new THREE.BoxGeometry(W + 0.6, 0.12, D + 0.6), new THREE.MeshStandardMaterial({ color: '#c9c4bb', roughness: 0.9 }));
  slab.position.y = -0.06; slab.receiveShadow = true; grp.add(slab);
  const wallMat = new THREE.MeshStandardMaterial({ color: '#eceae6', roughness: 0.85, transparent: true, opacity: 0.92 });
  const rooms = [];
  data.rooms.forEach((r) => {
    if (r.x == null) return;
    const a = toWorld(r.x, r.y), b = toWorld(r.x + r.w, r.y + r.h), w = b.x - a.x, d = b.z - a.z, cx = (a.x + b.x) / 2, cz = (a.z + b.z) / 2;
    const col = roomColor(r);
    const tex = floorTexture(new THREE.Color(col).lerp(new THREE.Color('#b08a63'), 0.55).getStyle()); tex.repeat.set(Math.max(1, w / 2), Math.max(1, d / 2));
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.05, d - 0.05), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.7 }));
    floor.rotation.x = -Math.PI / 2; floor.position.set(cx, 0.005, cz); floor.receiveShadow = true;
    floor.userData = { floor: true, room: r.id }; grp.add(floor);
    // glow plane: lights up with the room's lights
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.1, d - 0.1), new THREE.MeshBasicMaterial({ color: '#FFC861', transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.rotation.x = -Math.PI / 2; glow.position.set(cx, 0.02, cz); grp.add(glow);
    // walls with a door gap on each side
    const T = 0.12, gap = 1.0;
    const wall = (x1, z1, x2, z2) => {
      const len = Math.hypot(x2 - x1, z2 - z1); if (len < 0.2) return;
      const parts = len > gap + 0.8 ? [[0, (len - gap) / 2], [(len + gap) / 2, len]] : [[0, len]];
      parts.forEach(([s0, s1]) => {
        const l = s1 - s0, m = new THREE.Mesh(new THREE.BoxGeometry(l, WALL, T), wallMat);
        const ux = (x2 - x1) / len, uz = (z2 - z1) / len, mid = (s0 + s1) / 2;
        m.position.set(x1 + ux * mid, WALL / 2, z1 + uz * mid); m.rotation.y = -Math.atan2(uz, ux);
        m.castShadow = true; m.receiveShadow = true; m.userData.wall = true; grp.add(m);
      });
    };
    wall(a.x, a.z, b.x, a.z); wall(a.x, b.z, b.x, b.z); wall(a.x, a.z, a.x, b.z); wall(b.x, a.z, b.x, b.z);
    const lab = labelSprite(r.name); lab.position.set(cx, WALL + 0.9, cz); grp.add(lab);
    rooms.push({ id: r.id, name: r.name, cx, cz, w, d, glow, label: lab });
  });
  // devices
  const devs = new Map();
  data.devices.forEach((d) => {
    if (!d.room || d.x == null) return;
    const p = toWorld(d.x, d.y), col = TYPE_ICON_COLOR[d.type] || '#cfd6e4';
    const g = new THREE.Group(); g.position.set(p.x, 0, p.z);
    const h = d.type === 'light' ? 2.3 : d.type === 'camera' ? 2.2 : d.type === 'tv' ? 1.2 : d.type === 'thermostat' || d.type === 'lock' ? 1.4 : 0.9;
    let body;
    if (d.type === 'tv') body = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.58, 0.06), new THREE.MeshStandardMaterial({ color: '#0d0f14', roughness: 0.3, metalness: 0.4, emissive: col, emissiveIntensity: 0 }));
    else if (d.type === 'light') body = new THREE.Mesh(new THREE.SphereGeometry(0.22, 24, 16), new THREE.MeshStandardMaterial({ color: '#fff7e0', emissive: '#FFC861', emissiveIntensity: 0 }));
    else body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 20, 14), new THREE.MeshStandardMaterial({ color: col, roughness: 0.4, emissive: col, emissiveIntensity: 0.15 }));
    body.position.y = h; body.castShadow = true; g.add(body);
    if (d.type !== 'light') { const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, h, 6), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.25 })); stem.position.y = h / 2; g.add(stem); }
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.34, 32), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.5, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03; g.add(ring);
    let light = null;
    if (d.type === 'light') { light = new THREE.PointLight('#FFC861', 0, 6, 1.6); light.position.y = h - 0.1; g.add(light); }
    body.userData.dev = d.id; ring.userData.dev = d.id;
    const lab = labelSprite(d.name); lab.scale.set(1.1, 0.28, 1); lab.position.y = h + 0.35; lab.visible = false; g.add(lab);
    grp.add(g);
    devs.set(d.id, { g, body, light, ring, lab, type: d.type, h });
  });
  return { grp, rooms, devs };
}

function paintDevices(data) {
  if (!st) return;
  const lit = {};
  data.devices.forEach((d) => {
    const m = st.model.devs.get(d.id); if (!m) return;
    const on = d.type === 'lock' ? !!d.locked : d.type === 'blind' ? (d.position || 0) > 0 : !!d.on;
    const lvl = d.type === 'light' ? (on ? Math.max(0.15, (d.level == null ? 100 : d.level) / 100) : 0) : 0;
    if (d.type === 'light') {
      m.body.material.emissiveIntensity = on ? 0.6 + lvl * 1.6 : 0;
      if (d.color) m.body.material.emissive.set(d.color);
      m.light.intensity = on ? 3 + lvl * 9 : 0; if (d.color) m.light.color.set(d.color);
      if (on) lit[d.room] = (lit[d.room] || 0) + lvl;
    } else if (d.type === 'tv') {
      m.body.material.emissiveIntensity = on ? 0.55 : 0;
    } else {
      m.body.material.emissiveIntensity = on ? 0.9 : 0.12;
    }
    m.ring.material.opacity = on ? 0.9 : 0.35;
  });
  st.model.rooms.forEach((r) => { r.glow.material.opacity = Math.min(0.22, (lit[r.id] || 0) * 0.12); });
}

function setMode(mode) {
  if (!st) return;
  st.mode = mode;
  const cam = st.camera;
  if (mode === 'walk') {
    st.controls.enabled = false;
    const r = st.model.rooms.find((x) => x.id === st.focusRoom) || st.model.rooms[0];
    const p = r ? new THREE.Vector3(r.cx - r.w * 0.3, EYE, r.cz + r.d * 0.38) : new THREE.Vector3(0, EYE, D / 2 - 1);
    st.walk = { yaw: Math.PI - 0.5, pitch: -0.12, target: p.clone() };
    cam.position.copy(p);
    st.model.rooms.forEach((x) => { x.label.visible = false; });
    st.model.devs.forEach((x) => { x.lab.visible = true; });
  } else {
    st.controls.enabled = true; st.walk = null;
    cam.position.set(0, 17, 15); st.controls.target.set(0, 0, 0); st.controls.update();
    st.model.rooms.forEach((x) => { x.label.visible = true; });
    st.model.devs.forEach((x) => { x.lab.visible = false; });
  }
  st.onMode && st.onMode(mode);
}

export function mount(el, data, opts) {
  unmount();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.outputColorSpace = THREE.SRGBColorSpace;
  el.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(opts.dark ? '#0b0d12' : '#dfe6ee', 35, 80);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
  scene.add(new THREE.HemisphereLight(opts.dark ? '#8fa3c7' : '#ffffff', '#2a2418', opts.night ? 0.35 : 1.1));
  const sun = new THREE.DirectionalLight('#fff3dd', opts.night ? 0.25 : 2.2);
  sun.position.set(12, 22, 9); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 16, bottom: -16 }); scene.add(sun);
  const model = build(data); scene.add(model.grp);
  // a real 3D scan of the house (Polycam / 3D Scanner App / RoomPlan export) sized to the plan; the built walls fade away
  if (opts.scan && opts.scan.ext) loadScan(opts.scan, scene, model);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.47; controls.minDistance = 4; controls.maxDistance = 45;
  st = { el, renderer, scene, camera, controls, model, mode: 'orbit', onPick: opts.onPick, onMode: opts.onMode, focusRoom: opts.room, keys: {}, raf: 0 };
  const size = () => { const w = el.clientWidth || 600, h = el.clientHeight || 400; renderer.setSize(w, h, false); renderer.domElement.style.width = '100%'; renderer.domElement.style.height = '100%'; camera.aspect = w / h; camera.updateProjectionMatrix(); };
  st.ro = new ResizeObserver(size); st.ro.observe(el); size();
  setMode(opts.mode || 'orbit');
  paintDevices(data);

  // picking: tap a device to open it; in Walk mode tap the floor to walk there
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  let down = null;
  const dom = renderer.domElement;
  dom.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now(), yaw: st.walk && st.walk.yaw, pitch: st.walk && st.walk.pitch }; if (st.walk) dom.setPointerCapture(e.pointerId); });
  dom.addEventListener('pointermove', (e) => {
    if (st.walk && down && e.buttons) { st.walk.yaw = down.yaw - (e.clientX - down.x) * 0.005; st.walk.pitch = Math.max(-1.2, Math.min(1.2, down.pitch - (e.clientY - down.y) * 0.004)); }
    // hover labels in orbit mode
    if (!st.walk && !e.buttons) {
      const b = dom.getBoundingClientRect(); ndc.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1);
      ray.setFromCamera(ndc, camera); const hit = ray.intersectObjects(model.grp.children, true).find((h) => h.object.userData.dev);
      model.devs.forEach((m, id) => { m.lab.visible = !!(hit && hit.object.userData.dev === id); });
      dom.style.cursor = hit ? 'pointer' : 'grab';
    }
  });
  dom.addEventListener('pointerup', (e) => {
    if (!down) return; const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y); down = null;
    if (moved > 6) return;
    const b = dom.getBoundingClientRect(); ndc.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hits = ray.intersectObjects(model.grp.children, true);
    const dv = hits.find((h) => h.object.userData.dev);
    if (dv) { st.onPick && st.onPick(dv.object.userData.dev); return; }
    const fl = hits.find((h) => h.object.userData.floor);
    if (fl && st.walk) { st.walk.target.set(Math.max(-W / 2 + 0.4, Math.min(W / 2 - 0.4, fl.point.x)), EYE, Math.max(-D / 2 + 0.4, Math.min(D / 2 - 0.4, fl.point.z))); }
    else if (fl && fl.object.userData.room && !st.walk) { st.focusRoom = fl.object.userData.room; const r = model.rooms.find((x) => x.id === st.focusRoom); if (r) st.fly = { pos: new THREE.Vector3(r.cx, 9, r.cz + 7), tgt: new THREE.Vector3(r.cx, 0, r.cz) }; }
  });
  st.kd = (e) => { if (/^(Arrow|Key[WASD])/.test(e.code)) { st.keys[e.code] = true; if (st.walk) e.preventDefault(); } };
  st.ku = (e) => { st.keys[e.code] = false; };
  window.addEventListener('keydown', st.kd); window.addEventListener('keyup', st.ku);

  const clock = new THREE.Clock();
  const loop = () => {
    if (!st) return;
    const dt = Math.min(0.05, clock.getDelta());
    if (st.walk) {
      const w = st.walk, k = st.keys, sp = 2.6 * dt;
      const fwd = new THREE.Vector3(Math.sin(w.yaw), 0, Math.cos(w.yaw)), right = new THREE.Vector3(fwd.z, 0, -fwd.x);
      if (k.ArrowUp || k.KeyW) w.target.addScaledVector(fwd, sp);
      if (k.ArrowDown || k.KeyS) w.target.addScaledVector(fwd, -sp);
      if (k.KeyA) w.target.addScaledVector(right, sp);
      if (k.KeyD) w.target.addScaledVector(right, -sp);
      if (k.ArrowLeft) w.yaw += 1.6 * dt; if (k.ArrowRight) w.yaw -= 1.6 * dt;
      camera.position.lerp(w.target, 0.08);
      camera.lookAt(camera.position.x + Math.sin(w.yaw) * Math.cos(w.pitch), camera.position.y + Math.sin(w.pitch), camera.position.z + Math.cos(w.yaw) * Math.cos(w.pitch));
    } else {
      if (st.fly) { camera.position.lerp(st.fly.pos, 0.07); controls.target.lerp(st.fly.tgt, 0.07); if (camera.position.distanceTo(st.fly.pos) < 0.05) st.fly = null; }
      controls.update();
    }
    renderer.render(scene, camera);
    st.raf = requestAnimationFrame(loop);
  };
  loop();
  return { setMode, update: paintDevices };
}
export function update(data) { paintDevices(data); }
export function mode(m) { setMode(m); }
export function walkTo(roomId) { if (!st) return; st.focusRoom = roomId; setMode('walk'); }
export function unmount() {
  if (!st) return;
  cancelAnimationFrame(st.raf); st.ro.disconnect();
  window.removeEventListener('keydown', st.kd); window.removeEventListener('keyup', st.ku);
  st.renderer.dispose(); st.renderer.domElement.remove();
  st.scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } });
  st = null;
}
