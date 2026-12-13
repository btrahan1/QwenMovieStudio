/**
 * 3D Cel-Shaded Anime Action Stage (Three.js).
 *
 * Renders 30fps cel-shaded 3D action choreography with flat toon shading,
 * crisp black ink outlines, glowing thrusters, plasma bolts, and dynamic
 * camera work so 3D action shots cut seamlessly into 2D Flux WebToon + Sonic
 * talking character shots!
 *
 * Driven deterministically by headless Chrome (server/render3d.ts) via:
 *   window.initScene3D({ preset, width, height, durationSec, backdropUrl, seed })
 *   window.renderFrame3D(tSec)
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export type Scene3DPreset =
  | 'orbital_patrol'
  | 'dreadnought_reveal'
  | 'swarm_launch'
  | 'space_dogfight'
  | 'train_chase'
  | 'dbz_powerup'
  | 'dbz_flash_clash'
  | 'dbz_beam_clash';

export interface Scene3DConfig {
  preset: Scene3DPreset;
  width: number;
  height: number;
  durationSec: number;
  backdropUrl?: string;
  seed?: number;
  models?: {
    hero?: string;
    dreadnought?: string;
    drone?: string;
  };
}

declare global {
  interface Window {
    initScene3D: (cfg: Scene3DConfig) => Promise<void>;
    renderFrame3D: (tSec: number) => void;
    __stage3dReady?: boolean;
  }
}

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let currentPreset: Scene3DPreset = 'orbital_patrol';
let currentDur = 5.0;

// Active scene actors for deterministic animation
let heroShip: THREE.Group | null = null;
let wingmanShip: THREE.Group | null = null;
let dreadnought: THREE.Group | null = null;
let dreadnoughtVeins: THREE.MeshBasicMaterial | null = null;
let drones: Array<{ mesh: THREE.Group; phase: number; laneX: number; laneY: number; speed: number; offsetZ: number }> = [];
let bolts: Array<{ mesh: THREE.Mesh; startX: number; startY: number; startZ: number; vx: number; vy: number; vz: number; period: number; phase: number }> = [];
let heroThrusters: THREE.Mesh[] = [];
let earthGroup: THREE.Group | null = null;
let starPoints: THREE.Points | null = null;
let speedLines: THREE.LineSegments | null = null;

// Train Chase actors
let trainGroup: THREE.Group | null = null;
let trainScrollMeshes: Array<{ mesh: THREE.Object3D; baseZ: number; span: number }> = [];
let steamPuffs: Array<{ mesh: THREE.Mesh; phase: number; driftX: number }> = [];
let railSparks: Array<{ mesh: THREE.Mesh; phase: number; side: number }> = [];

// DBZ / LitRPG Arena actors
interface FighterActor {
  root: THREE.Group;
  leftArm: THREE.Group;
  rightArm: THREE.Group;
  auraOuter: THREE.Mesh;
  auraInner: THREE.Mesh;
}
let fighterA: FighterActor | null = null;
let fighterB: FighterActor | null = null;
let floatingRocks: Array<{ mesh: THREE.Group; baseX: number; baseY: number; baseZ: number; speed: number; phase: number }> = [];
let lightningArcs: THREE.LineSegments[] = [];
let beamA: THREE.Group | null = null;
let beamB: THREE.Group | null = null;
let clashSphere: THREE.Group | null = null;
let flashBurst: THREE.Group | null = null;
let shockRing: THREE.Mesh | null = null;

function createToonGradient(): THREE.DataTexture {
  // 3-step anime cel-shading ramp: deep shadow, crisp midtone, bright highlight
  const data = new Uint8Array([
    68, 68, 68, 255,
    165, 165, 165, 255,
    255, 255, 255, 255,
  ]);
  const tex = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

const toonGrad = createToonGradient();
const outlineMat = new THREE.MeshBasicMaterial({ color: 0x060912, side: THREE.BackSide });
const gltfLoader = new GLTFLoader();
const glbCache = new Map<string, THREE.Group | null>();
const texCache = new Map<string, THREE.CanvasTexture | null>();

/**
 * Crop the non-white foreground silhouette of a companion concept .png onto a
 * 1024x1024 CanvasTexture so planar UV projection maps the exact panel lines,
 * amber canopy, vents, and hull markings onto untextured Hunyuan3D .glb sculpts!
 */
function loadCroppedTexture(imageUrl: string): Promise<THREE.CanvasTexture | null> {
  if (texCache.has(imageUrl)) return Promise.resolve(texCache.get(imageUrl) ?? null);
  return new Promise((resolvePromise) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const tmp = document.createElement('canvas');
      tmp.width = w;
      tmp.height = h;
      const tctx = tmp.getContext('2d');
      if (!tctx) { texCache.set(imageUrl, null); resolvePromise(null); return; }
      tctx.drawImage(img, 0, 0);
      const pixels = tctx.getImageData(0, 0, w, h).data;

      let minX = w, minY = h, maxX = 0, maxY = 0;
      for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
          const i = (y * w + x) * 4;
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];
          if (a > 20 && (r < 242 || g < 242 || b < 242)) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX <= minX || maxY <= minY) { minX = 0; minY = 0; maxX = w - 1; maxY = h - 1; }
      const cw = maxX - minX + 1;
      const ch = maxY - minY + 1;

      const out = document.createElement('canvas');
      out.width = 1024;
      out.height = 1024;
      const octx = out.getContext('2d')!;
      octx.drawImage(tmp, minX, minY, cw, ch, 0, 0, 1024, 1024);

      const tex = new THREE.CanvasTexture(out);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.flipY = true;
      tex.needsUpdate = true;
      texCache.set(imageUrl, tex);
      resolvePromise(tex);
    };
    img.onerror = () => { texCache.set(imageUrl, null); resolvePromise(null); };
    img.src = imageUrl;
  });
}

/** Vertex-normal extruded ink outline material — hugs complex .glb silhouettes cleanly! */
function makeGlbOutlineMaterial(thickness = 0.018): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uThickness: { value: thickness },
      uColor: { value: new THREE.Color(0x060912) },
    },
    vertexShader: `
      uniform float uThickness;
      void main() {
        vec3 pos = position + normalize(normal) * uThickness;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      void main() {
        gl_FragColor = vec4(uColor, 1.0);
      }
    `,
    side: THREE.BackSide,
  });
}

/**
 * Load a .glb model from /assets3d/, normalize its scale & facing, and auto-wrap
 * every mesh in our Heavy Metal 3-step anime cel-shader + vertex-normal ink outline.
 * Returns null cleanly if the file does not exist (falls back to procedural ships).
 */
async function loadToonGlb(
  url: string,
  opts: {
    targetLength: number;
    baseColor: number;
    emissive?: number;
    emissiveIntensity?: number;
    outlineThickness?: number;
    yawOffset?: number;
  }
): Promise<THREE.Group | null> {
  if (!glbCache.has(url)) {
    try {
      const check = await fetch(url, { method: 'HEAD' });
      if (!check.ok) {
        glbCache.set(url, null);
        return null;
      }
      const gltf = await gltfLoader.loadAsync(url);
      glbCache.set(url, gltf.scene);
    } catch {
      glbCache.set(url, null);
      return null;
    }
  }
  const template = glbCache.get(url);
  if (!template) return null;

  const model = template.clone(true);

  // Check for companion concept .png texture (e.g. valkyrie.png beside valkyrie.glb)
  const companionTexUrl = url.replace(/\.glb$/i, '.png');
  const projectedTex = await loadCroppedTexture(companionTexUrl);

  // Measure raw bounds and normalize to targetLength centered at origin
  const rawBox = new THREE.Box3().setFromObject(model);
  const rawSize = new THREE.Vector3();
  const rawCenter = new THREE.Vector3();
  rawBox.getSize(rawSize);
  rawBox.getCenter(rawCenter);

  const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z, 0.001);
  const scale = opts.targetLength / maxDim;

  const pivot = new THREE.Group();
  model.position.sub(rawCenter);
  pivot.add(model);
  pivot.scale.setScalar(scale);

  // Compute planar UV projection in normalized pre-yaw space (matches 3DModelGenerator!)
  pivot.updateMatrixWorld(true);
  const projBox = new THREE.Box3().setFromObject(model);
  const projSize = projBox.getSize(new THREE.Vector3());
  const dx = Math.max(0.0001, projSize.x);
  const dy = Math.max(0.0001, projSize.y);
  const posWorld = new THREE.Vector3();

  // Apply 3-step anime MeshToonMaterial + vertex-normal ink outline to every mesh
  const outlineThicknessLocal = (opts.outlineThickness ?? 0.025) / Math.max(scale, 0.001);
  const glbOutline = makeGlbOutlineMaterial(outlineThicknessLocal);
  const meshes: THREE.Mesh[] = [];
  model.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
  });

  for (const mesh of meshes) {
    mesh.geometry = mesh.geometry.clone();
    if (mesh.geometry && !mesh.geometry.attributes.normal) {
      mesh.geometry.computeVertexNormals();
    }
    const origMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const origMap = (origMat as THREE.MeshStandardMaterial | undefined)?.map ?? null;
    const activeMap = origMap ?? projectedTex;

    // If using companion projected texture on an untextured Hunyuan3D sculpt, generate planar UVs
    if (!origMap && projectedTex && mesh.geometry.attributes.position) {
      const pos = mesh.geometry.attributes.position;
      const uvs = new Float32Array(pos.count * 2);
      for (let i = 0; i < pos.count; i++) {
        posWorld.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
        uvs[i * 2] = Math.max(0.005, Math.min(0.995, (posWorld.x - projBox.min.x) / dx));
        uvs[i * 2 + 1] = Math.max(0.005, Math.min(0.995, (posWorld.y - projBox.min.y) / dy));
      }
      mesh.geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }

    const origColor = (origMat as THREE.MeshStandardMaterial | undefined)?.color;
    const useColor = activeMap
      ? new THREE.Color(0xffffff)
      : origColor && (origColor.r + origColor.g + origColor.b) < 2.6
        ? origColor.clone().lerp(new THREE.Color(opts.baseColor), 0.55)
        : new THREE.Color(opts.baseColor);

    mesh.material = new THREE.MeshToonMaterial({
      color: useColor,
      map: activeMap,
      gradientMap: toonGrad,
      emissive: new THREE.Color(opts.emissive ?? 0x000000),
      emissiveIntensity: activeMap ? Math.min(opts.emissiveIntensity ?? 0, 0.12) : (opts.emissiveIntensity ?? 0),
    });

    const outlineMesh = new THREE.Mesh(mesh.geometry, glbOutline);
    outlineMesh.position.copy(mesh.position);
    outlineMesh.rotation.copy(mesh.rotation);
    outlineMesh.scale.copy(mesh.scale);
    mesh.parent?.add(outlineMesh);
  }

  const wrapper = new THREE.Group();
  if (opts.yawOffset) pivot.rotation.y = opts.yawOffset;
  wrapper.add(pivot);
  return wrapper;
}

function makeToonMesh(geo: THREE.BufferGeometry, color: number, outlineScale = 1.045): THREE.Group {
  const g = new THREE.Group();
  const mat = new THREE.MeshToonMaterial({ color, gradientMap: toonGrad });
  const main = new THREE.Mesh(geo, mat);
  g.add(main);
  const outline = new THREE.Mesh(geo, outlineMat);
  outline.scale.setScalar(outlineScale);
  g.add(outline);
  return g;
}

/** Build cel-shaded Valkyrie-7 orbital interceptor starfighter. */
function buildStarfighter(accentColor = 0xf59e0b): { group: THREE.Group; thrusters: THREE.Mesh[] } {
  const root = new THREE.Group();
  const thrusters: THREE.Mesh[] = [];

  // Sleek tapered fuselage
  const nose = makeToonMesh(new THREE.ConeGeometry(0.42, 2.8, 6), 0x334155, 1.05);
  nose.rotation.x = -Math.PI / 2;
  nose.position.z = -1.6;
  root.add(nose);

  const body = makeToonMesh(new THREE.BoxGeometry(0.92, 0.46, 2.5), 0x1e293b, 1.05);
  body.position.z = 0.2;
  root.add(body);

  // Accent stripe along spine
  const stripe = makeToonMesh(new THREE.BoxGeometry(0.28, 0.08, 2.2), accentColor, 1.04);
  stripe.position.set(0, 0.25, 0.1);
  root.add(stripe);

  // Gold tinted cockpit canopy
  const canopy = makeToonMesh(new THREE.SphereGeometry(0.34, 10, 8), 0xfbbf24, 1.06);
  canopy.scale.set(0.95, 0.62, 2.1);
  canopy.position.set(0, 0.28, -0.55);
  root.add(canopy);

  // Swept delta wings (left & right)
  for (const side of [-1, 1]) {
    const wing = makeToonMesh(new THREE.BoxGeometry(2.4, 0.09, 1.25), 0x334155, 1.05);
    wing.position.set(side * 1.45, -0.02, 0.45);
    wing.rotation.y = side * -0.28;
    wing.rotation.z = side * -0.08;
    root.add(wing);

    // Wingtip accent strip
    const tip = makeToonMesh(new THREE.BoxGeometry(0.45, 0.11, 1.15), accentColor, 1.05);
    tip.position.set(side * 2.45, -0.09, 0.72);
    tip.rotation.y = side * -0.28;
    root.add(tip);

    // Twin vertical tail stabilizers
    const fin = makeToonMesh(new THREE.BoxGeometry(0.08, 0.85, 0.95), 0x475569, 1.06);
    fin.position.set(side * 0.62, 0.42, 1.15);
    fin.rotation.z = side * -0.22;
    root.add(fin);

    // Under-wing proton cannon pod
    const pod = makeToonMesh(new THREE.CylinderGeometry(0.09, 0.11, 1.35, 8), 0x64748b, 1.07);
    pod.rotation.x = Math.PI / 2;
    pod.position.set(side * 1.1, -0.18, -0.1);
    root.add(pod);

    // Twin engine nacelles + glowing cyan ion plume
    const nozzle = makeToonMesh(new THREE.CylinderGeometry(0.22, 0.26, 0.55, 8), 0x0f172a, 1.06);
    nozzle.rotation.x = Math.PI / 2;
    nozzle.position.set(side * 0.34, 0, 1.55);
    root.add(nozzle);

    const flameMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.92 });
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.19, 1.9, 8), flameMat);
    flame.rotation.x = Math.PI / 2;
    flame.position.set(side * 0.34, 0, 2.75);
    root.add(flame);
    thrusters.push(flame);
  }

  return { group: root, thrusters };
}

/** Build monolithic obsidian Alien Dreadnought with pulsing violet veins. */
function buildDreadnought(): { group: THREE.Group; veinMat: THREE.MeshBasicMaterial } {
  const root = new THREE.Group();

  const hull = makeToonMesh(new THREE.ConeGeometry(7.5, 28, 4), 0x111320, 1.025);
  hull.rotation.x = Math.PI / 2;
  hull.rotation.z = Math.PI / 4;
  hull.scale.set(1.25, 1.0, 0.45);
  root.add(hull);

  const upperDeck = makeToonMesh(new THREE.BoxGeometry(6.2, 2.4, 15.0), 0x1a1d30, 1.03);
  upperDeck.position.set(0, 2.0, -2.5);
  root.add(upperDeck);

  // Glowing violet energy veins & firing trench core
  const veinMat = new THREE.MeshBasicMaterial({ color: 0xd946ef });
  for (const side of [-1, 1]) {
    const vein = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.32, 20.0), veinMat);
    vein.position.set(side * 3.1, 0.9, -1.5);
    root.add(vein);

    const wingBlade = makeToonMesh(new THREE.BoxGeometry(9.5, 0.7, 8.5), 0x0e101c, 1.03);
    wingBlade.position.set(side * 7.8, -0.3, -4.5);
    wingBlade.rotation.y = side * 0.32;
    root.add(wingBlade);
  }

  const core = new THREE.Mesh(new THREE.SphereGeometry(2.0, 14, 12), veinMat);
  core.position.set(0, -0.4, 9.5);
  root.add(core);

  return { group: root, veinMat };
}

/** Build razor-winged Obsidian Swarm Drone. */
function buildDrone(): THREE.Group {
  const g = new THREE.Group();
  const body = makeToonMesh(new THREE.OctahedronGeometry(0.45, 0), 0x111827, 1.08);
  body.scale.set(1.0, 0.55, 1.9);
  g.add(body);
  for (const side of [-1, 1]) {
    const blade = makeToonMesh(new THREE.BoxGeometry(1.5, 0.06, 0.55), 0x1e1b4b, 1.07);
    blade.position.set(side * 0.85, 0, 0.1);
    blade.rotation.y = side * 0.42;
    g.add(blade);
  }
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 8), new THREE.MeshBasicMaterial({ color: 0xf43f5e }));
  eye.position.set(0, 0.05, 0.72);
  g.add(eye);
  return g;
}

/** Build glowing stylized cel-shaded Earth horizon + atmospheric rim + starfield. */
function buildOrbitalEnvironment(): { earth: THREE.Group; stars: THREE.Points } {
  const earth = new THREE.Group();

  // Giant curved planet below camera
  const planetGeo = new THREE.SphereGeometry(48, 48, 32);
  const planetMat = new THREE.MeshToonMaterial({ color: 0x0284c7, gradientMap: toonGrad });
  const planet = new THREE.Mesh(planetGeo, planetMat);
  earth.add(planet);

  // Stylized white cloud arcs wrapped around the sphere
  const cloudMat = new THREE.MeshBasicMaterial({ color: 0xe0f2fe, transparent: true, opacity: 0.55 });
  for (let i = 0; i < 18; i++) {
    const c = new THREE.Mesh(new THREE.TorusGeometry(48.35, 0.85 + (i % 3) * 0.45, 6, 36, 0.55 + (i % 4) * 0.2), cloudMat);
    c.rotation.x = (i * 0.47) % Math.PI;
    c.rotation.y = (i * 1.13) % (Math.PI * 2);
    earth.add(c);
  }

  // Cyan atmospheric glow rim
  const atmoMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.24, side: THREE.BackSide });
  const atmo = new THREE.Mesh(new THREE.SphereGeometry(50.2, 40, 28), atmoMat);
  earth.add(atmo);

  earth.position.set(0, -52.5, -22);

  // Crisp multi-brightness starfield
  const starCount = 900;
  const pos = new Float32Array(starCount * 3);
  let s = 1337;
  const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
  for (let i = 0; i < starCount; i++) {
    pos[i * 3] = (rand() - 0.5) * 260;
    pos[i * 3 + 1] = rand() * 140 - 30;
    pos[i * 3 + 2] = -60 - rand() * 180;
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xf8fafc, size: 0.55 }));

  return { earth, stars };
}

function buildSpeedLines(): THREE.LineSegments {
  const verts: number[] = [];
  let s = 4242;
  const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
  for (let i = 0; i < 65; i++) {
    const angle = rand() * Math.PI * 2;
    const r = 4.5 + rand() * 9.0;
    const x = Math.cos(angle) * r;
    const y = Math.sin(angle) * r * 0.65;
    const z = -5 - rand() * 45;
    verts.push(x, y, z, x, y, z + 5.5);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  const mat = new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.35 });
  return new THREE.LineSegments(geo, mat);
}

/** Build a cel-shaded Heavy Metal midnight steam locomotive + 3 lit carriages. */
function buildMidnightTrain(): THREE.Group {
  const root = new THREE.Group();

  // Heavy iron boiler
  const boiler = makeToonMesh(new THREE.CylinderGeometry(1.15, 1.15, 6.2, 12), 0x1e293b, 1.045);
  boiler.rotation.x = Math.PI / 2;
  boiler.position.set(0, 1.9, -2.0);
  root.add(boiler);

  // Brass boiler bands
  for (const bz of [-4.2, -2.0, 0.2]) {
    const band = makeToonMesh(new THREE.TorusGeometry(1.19, 0.08, 6, 16), 0xf59e0b, 1.05);
    band.position.set(0, 1.9, bz);
    root.add(band);
  }

  // Smokestack & cowcatcher
  const stack = makeToonMesh(new THREE.CylinderGeometry(0.42, 0.3, 1.8, 10), 0x0f172a, 1.06);
  stack.position.set(0, 3.3, -4.1);
  root.add(stack);

  const catcher = makeToonMesh(new THREE.ConeGeometry(1.35, 2.2, 4), 0x334155, 1.05);
  catcher.rotation.x = -Math.PI / 2;
  catcher.rotation.z = Math.PI / 4;
  catcher.position.set(0, 0.9, -5.8);
  root.add(catcher);

  // Engineer cab with warm amber window glow
  const cab = makeToonMesh(new THREE.BoxGeometry(2.6, 2.9, 2.8), 0x1e293b, 1.04);
  cab.position.set(0, 2.55, 2.3);
  root.add(cab);
  const cabRoof = makeToonMesh(new THREE.BoxGeometry(3.0, 0.25, 3.4), 0x475569, 1.04);
  cabRoof.position.set(0, 4.1, 2.3);
  root.add(cabRoof);

  // Blazing golden headlamp + volumetric light cone
  const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.42, 10, 10), new THREE.MeshBasicMaterial({ color: 0xfef08a }));
  lamp.position.set(0, 2.4, -5.15);
  root.add(lamp);
  const beam = new THREE.Mesh(
    new THREE.ConeGeometry(3.4, 15, 14, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xfef08a, transparent: true, opacity: 0.16, side: THREE.DoubleSide })
  );
  beam.rotation.x = Math.PI / 2;
  beam.position.set(0, 2.0, -12.6);
  root.add(beam);

  // Iron wheels
  for (const wz of [-4.0, -2.0, 0.2, 2.4]) {
    for (const side of [-1, 1]) {
      const w = makeToonMesh(new THREE.CylinderGeometry(0.7, 0.7, 0.22, 12), 0x475569, 1.07);
      w.rotation.z = Math.PI / 2;
      w.position.set(side * 1.25, 0.72, wz);
      root.add(w);
    }
  }

  // 3 illuminated passenger carriages trailing behind
  const winMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24 });
  for (let c = 0; c < 3; c++) {
    const cz = 8.4 + c * 9.2;
    const car = makeToonMesh(new THREE.BoxGeometry(2.65, 2.75, 8.2), c % 2 === 0 ? 0x1e293b : 0x263248, 1.03);
    car.position.set(0, 2.2, cz);
    root.add(car);
    const roof = makeToonMesh(new THREE.CylinderGeometry(1.4, 1.4, 8.3, 10, 1, false, 0, Math.PI), 0x334155, 1.03);
    roof.rotation.z = Math.PI / 2;
    roof.rotation.y = Math.PI / 2;
    roof.scale.set(1, 0.4, 1);
    roof.position.set(0, 3.58, cz);
    root.add(roof);
    for (let wi = -2; wi <= 2; wi++) {
      for (const side of [-1, 1]) {
        const win = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.78, 1.0), winMat);
        win.position.set(side * 1.35, 2.45, cz + wi * 1.45);
        root.add(win);
      }
    }
  }
  return root;
}

/** Build a cel-shaded DBZ/LitRPG anime martial-arts fighter with poseable arms & roaring ki aura. */
function buildAnimeFighter(opts: {
  giColor: number;
  accentColor: number;
  hairColor: number;
  auraColor: number;
  skinColor?: number;
}): FighterActor {
  const root = new THREE.Group();

  // Torso (tapered heroic chest)
  const torso = makeToonMesh(new THREE.CylinderGeometry(0.56, 0.4, 1.35, 8), opts.giColor, 1.07);
  torso.position.y = 0.2;
  root.add(torso);

  // Sash / belt
  const belt = makeToonMesh(new THREE.CylinderGeometry(0.44, 0.46, 0.24, 8), opts.accentColor, 1.07);
  belt.position.y = -0.45;
  root.add(belt);

  // Head + spiky anime hair
  const head = makeToonMesh(new THREE.SphereGeometry(0.38, 12, 10), opts.skinColor ?? 0xfdba74, 1.07);
  head.position.y = 1.2;
  root.add(head);

  const hairGroup = new THREE.Group();
  hairGroup.position.set(0, 1.38, 0);
  const spikeAngles = [
    [0, 0, 0, 0.28, 0.72],
    [0.45, 0.1, -0.55, 0.22, 0.62],
    [-0.45, 0.1, 0.55, 0.22, 0.62],
    [0.25, -0.35, -0.25, 0.2, 0.58],
    [-0.25, -0.35, 0.25, 0.2, 0.58],
    [0, -0.45, 0, 0.24, 0.6],
  ];
  for (const [rx, ry, rz, rad, len] of spikeAngles) {
    const spike = makeToonMesh(new THREE.ConeGeometry(rad, len, 5), opts.hairColor, 1.09);
    spike.rotation.set(rx, ry, rz);
    spike.position.set(-Math.sin(rz) * 0.24, 0.22, Math.sin(rx) * 0.18);
    hairGroup.add(spike);
  }
  root.add(hairGroup);

  // Legs in dynamic hovering combat stance
  for (const side of [-1, 1]) {
    const leg = makeToonMesh(new THREE.CylinderGeometry(0.2, 0.15, 1.35, 8), opts.giColor, 1.08);
    leg.position.set(side * 0.28, -1.15, side * 0.12);
    leg.rotation.z = side * 0.18;
    leg.rotation.x = side * -0.15;
    root.add(leg);

    const boot = makeToonMesh(new THREE.BoxGeometry(0.28, 0.36, 0.48), opts.accentColor, 1.08);
    boot.position.set(side * 0.42, -1.85, side * 0.22 + 0.08);
    root.add(boot);
  }

  // Poseable arms (pivoted at shoulders)
  const makeArm = (side: number): THREE.Group => {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.68, 0.72, 0);
    const arm = makeToonMesh(new THREE.CylinderGeometry(0.16, 0.13, 1.15, 8), opts.skinColor ?? 0xfdba74, 1.08);
    arm.position.set(0, -0.48, 0);
    pivot.add(arm);
    const bracer = makeToonMesh(new THREE.CylinderGeometry(0.16, 0.15, 0.34, 8), opts.accentColor, 1.09);
    bracer.position.set(0, -0.92, 0);
    pivot.add(bracer);
    root.add(pivot);
    return pivot;
  };
  const leftArm = makeArm(-1);
  const rightArm = makeArm(1);

  // Multi-layered roaring cel-shaded Ki Aura flames
  const auraOuter = new THREE.Mesh(
    new THREE.ConeGeometry(1.75, 5.2, 9, 1, true),
    new THREE.MeshBasicMaterial({ color: opts.auraColor, transparent: true, opacity: 0.36, side: THREE.DoubleSide })
  );
  auraOuter.position.y = 0.5;
  root.add(auraOuter);

  const auraInner = new THREE.Mesh(
    new THREE.ConeGeometry(1.1, 4.1, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.42, side: THREE.DoubleSide })
  );
  auraInner.position.y = 0.35;
  root.add(auraInner);

  return { root, leftArm, rightArm, auraOuter, auraInner };
}

/** Build a jagged electric ki lightning bolt line segment cluster. */
function buildLightningArc(color: number, radius = 2.1): THREE.LineSegments {
  const verts: number[] = [];
  let s = (color & 0xffff) + 911;
  const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
  for (let b = 0; b < 6; b++) {
    const a = (b / 6) * Math.PI * 2;
    let x = Math.cos(a) * radius * 0.4;
    let y = -1.6 + rand() * 1.2;
    let z = Math.sin(a) * radius * 0.4;
    for (let seg = 0; seg < 4; seg++) {
      const nx = x + (rand() - 0.5) * 1.3;
      const ny = y + 0.85 + rand() * 0.5;
      const nz = z + (rand() - 0.5) * 1.3;
      verts.push(x, y, z, nx, ny, nz);
      x = nx; y = ny; z = nz;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color }));
}

/** Build a blazing multi-layered anime energy beam (core + outer sheath + spiral rings). */
function buildEnergyBeam(outerColor: number): THREE.Group {
  const g = new THREE.Group();
  const core = new THREE.Mesh(
    new THREE.CylinderGeometry(0.45, 0.45, 1, 12),
    new THREE.MeshBasicMaterial({ color: 0xffffff })
  );
  core.rotation.z = Math.PI / 2;
  g.add(core);

  const sheath = new THREE.Mesh(
    new THREE.CylinderGeometry(1.05, 1.05, 1, 12, 1, true),
    new THREE.MeshBasicMaterial({ color: outerColor, transparent: true, opacity: 0.58, side: THREE.DoubleSide })
  );
  sheath.rotation.z = Math.PI / 2;
  g.add(sheath);
  return g;
}

window.initScene3D = async (cfg: Scene3DConfig) => {
  currentPreset = cfg.preset || 'orbital_patrol';
  currentDur = Math.max(1.0, cfg.durationSec || 5.0);

  if (!renderer) {
    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    document.body.innerHTML = '';
    document.body.appendChild(renderer.domElement);
  }
  renderer.setSize(cfg.width, cfg.height, false);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050814);
  camera = new THREE.PerspectiveCamera(48, cfg.width / cfg.height, 0.1, 400);

  // Reset all actors across every genre preset
  drones = [];
  bolts = [];
  heroThrusters = [];
  heroShip = null;
  wingmanShip = null;
  dreadnought = null;
  dreadnoughtVeins = null;
  speedLines = null;
  earthGroup = null;
  starPoints = null;
  trainGroup = null;
  trainScrollMeshes = [];
  steamPuffs = [];
  railSparks = [];
  fighterA = null;
  fighterB = null;
  floatingRocks = [];
  lightningArcs = [];
  beamA = null;
  beamB = null;
  clashSphere = null;
  flashBurst = null;
  shockRing = null;

  if (currentPreset === 'train_chase') {
    // Moonlit Midnight Express rushing through a rocky canyon
    scene.background = new THREE.Color(0x070b18);
    scene.fog = new THREE.FogExp2(0x0b1226, 0.011);

    const moonLight = new THREE.DirectionalLight(0xc7d2fe, 1.8);
    moonLight.position.set(-18, 28, -24);
    scene.add(moonLight);
    const warmTrain = new THREE.DirectionalLight(0xfbbf24, 1.35);
    warmTrain.position.set(12, 8, 12);
    scene.add(warmTrain);
    scene.add(new THREE.AmbientLight(0x1e293b, 0.95));

    // Giant glowing full moon + stars
    const moon = new THREE.Mesh(new THREE.SphereGeometry(9.5, 24, 20), new THREE.MeshBasicMaterial({ color: 0xfef9c3 }));
    moon.position.set(-22, 24, -75);
    scene.add(moon);
    const envStars = buildOrbitalEnvironment();
    starPoints = envStars.stars;
    scene.add(starPoints);

    // Ground & gleaming steel rail tracks
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(180, 260),
      new THREE.MeshToonMaterial({ color: 0x111827, gradientMap: toonGrad })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = 0;
    scene.add(ground);

    const railMat = new THREE.MeshBasicMaterial({ color: 0x94a3b8 });
    for (const side of [-1, 1]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.14, 220), railMat);
      rail.position.set(side * 1.15, 0.08, -20);
      scene.add(rail);
    }

    // Scrolling wooden rail ties + towering canyon cliffs rushing past!
    for (let i = 0; i < 42; i++) {
      const tie = new THREE.Mesh(
        new THREE.BoxGeometry(3.2, 0.1, 0.42),
        new THREE.MeshToonMaterial({ color: 0x3b2f2f, gradientMap: toonGrad })
      );
      const bz = -90 + i * 3.8;
      tie.position.set(0, 0.04, bz);
      scene.add(tie);
      trainScrollMeshes.push({ mesh: tie, baseZ: bz, span: 159.6 });
    }
    for (let i = 0; i < 20; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const h = 10 + (i % 5) * 5;
      const cliff = makeToonMesh(new THREE.ConeGeometry(6.5 + (i % 3) * 2, h, 5), 0x1e2538, 1.03);
      const bz = -95 + i * 10.5;
      cliff.position.set(side * (12 + (i % 3) * 4), h * 0.45, bz);
      scene.add(cliff);
      trainScrollMeshes.push({ mesh: cliff, baseZ: bz, span: 210 });
    }

    // Load optional /assets3d/train.glb or fall back to Heavy Metal procedural locomotive!
    const loadedTrain = await loadToonGlb('/assets3d/train.glb', {
      targetLength: 18,
      baseColor: 0x1e293b,
      outlineThickness: 0.09,
    });
    trainGroup = loadedTrain ?? buildMidnightTrain();
    scene.add(trainGroup);

    // Billowing cel-shaded steam puffs & orange rail sparks
    for (let i = 0; i < 16; i++) {
      const puff = new THREE.Mesh(
        new THREE.SphereGeometry(0.75 + (i % 3) * 0.25, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.65 })
      );
      scene.add(puff);
      steamPuffs.push({ mesh: puff, phase: i / 16, driftX: ((i % 5) - 2) * 0.35 });
    }
    for (let i = 0; i < 14; i++) {
      const sp = new THREE.Mesh(
        new THREE.BoxGeometry(0.12, 0.12, 0.8),
        new THREE.MeshBasicMaterial({ color: 0xf97316 })
      );
      scene.add(sp);
      railSparks.push({ mesh: sp, phase: i / 14, side: i % 2 === 0 ? -1 : 1 });
    }

    speedLines = buildSpeedLines();
    scene.add(speedLines);
    window.renderFrame3D(0);
    return;
  }

  if (currentPreset === 'dbz_powerup' || currentPreset === 'dbz_flash_clash' || currentPreset === 'dbz_beam_clash') {
    // Dragon Ball Z + LitRPG Storm Canyon Arena!
    scene.background = new THREE.Color(0x130b24);
    scene.fog = new THREE.FogExp2(0x1b1033, 0.008);

    const key = new THREE.DirectionalLight(0xfef08a, 2.2);
    key.position.set(16, 26, 18);
    scene.add(key);
    const leftGlow = new THREE.DirectionalLight(0x38bdf8, 1.4);
    leftGlow.position.set(-20, 6, 8);
    scene.add(leftGlow);
    const rightGlow = new THREE.DirectionalLight(0xd946ef, 1.5);
    rightGlow.position.set(20, 6, -8);
    scene.add(rightGlow);
    scene.add(new THREE.AmbientLight(0x3b2d5c, 0.9));

    // Cratered canyon ground + rocky spires around the arena perimeter
    const arenaFloor = new THREE.Mesh(
      new THREE.CylinderGeometry(75, 75, 1, 32),
      new THREE.MeshToonMaterial({ color: 0x3b2722, gradientMap: toonGrad })
    );
    arenaFloor.position.y = -4.5;
    scene.add(arenaFloor);

    const craterRing = makeToonMesh(new THREE.TorusGeometry(9.5, 0.85, 6, 20), 0x5c3d32, 1.04);
    craterRing.rotation.x = Math.PI / 2;
    craterRing.position.y = -3.9;
    scene.add(craterRing);

    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      const dist = 24 + (i % 3) * 8;
      const h = 9 + (i % 4) * 5;
      const spire = makeToonMesh(new THREE.ConeGeometry(3.8 + (i % 2) * 1.5, h, 5), 0x2d1f2d, 1.03);
      spire.position.set(Math.cos(a) * dist, h * 0.45 - 4.2, Math.sin(a) * dist);
      scene.add(spire);
    }

    // Levitating ki-charged boulders
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2;
      const r = 4.2 + (i % 4) * 2.4;
      const rock = makeToonMesh(new THREE.DodecahedronGeometry(0.35 + (i % 3) * 0.22, 0), 0x6b4c3b, 1.08);
      scene.add(rock);
      floatingRocks.push({
        mesh: rock,
        baseX: Math.cos(a) * r,
        baseY: -3.2 + (i % 3) * 0.6,
        baseZ: Math.sin(a) * r,
        speed: 0.7 + (i % 4) * 0.35,
        phase: i * 0.61,
      });
    }

    // Two cel-shaded anime fighters (Hero: Golden/Cyan Ki vs. Rival: Violet/Crimson Dark Mana)
    fighterA = buildAnimeFighter({
      giColor: 0xea580c,
      accentColor: 0x0284c7,
      hairColor: 0xfacc15,
      auraColor: 0xfde047,
    });
    fighterB = buildAnimeFighter({
      giColor: 0x1e1b4b,
      accentColor: 0xe11d48,
      hairColor: 0xc084fc,
      auraColor: 0xd946ef,
      skinColor: 0xe2e8f0,
    });
    scene.add(fighterA.root);
    scene.add(fighterB.root);

    // Crackling electric ki lightning arcs
    const arcA = buildLightningArc(0x38bdf8, 2.2);
    const arcB = buildLightningArc(0xf472b6, 2.2);
    fighterA.root.add(arcA);
    fighterB.root.add(arcB);
    lightningArcs.push(arcA, arcB);

    if (currentPreset === 'dbz_beam_clash') {
      beamA = buildEnergyBeam(0x38bdf8);
      beamB = buildEnergyBeam(0xd946ef);
      scene.add(beamA);
      scene.add(beamB);

      clashSphere = new THREE.Group();
      const core = new THREE.Mesh(
        new THREE.SphereGeometry(2.1, 16, 14),
        new THREE.MeshBasicMaterial({ color: 0xffffff })
      );
      const halo = new THREE.Mesh(
        new THREE.SphereGeometry(3.1, 16, 14),
        new THREE.MeshBasicMaterial({ color: 0xfde047, transparent: true, opacity: 0.45 })
      );
      const clashArc = buildLightningArc(0xfef08a, 3.6);
      clashSphere.add(core, halo, clashArc);
      lightningArcs.push(clashArc);
      scene.add(clashSphere);
    }

    if (currentPreset === 'dbz_flash_clash') {
      flashBurst = new THREE.Group();
      const burstCore = new THREE.Mesh(
        new THREE.OctahedronGeometry(1.6, 0),
        new THREE.MeshBasicMaterial({ color: 0xfef08a })
      );
      flashBurst.add(burstCore);
      scene.add(flashBurst);

      shockRing = new THREE.Mesh(
        new THREE.TorusGeometry(2.2, 0.22, 8, 24),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.85 })
      );
      scene.add(shockRing);
    }

    speedLines = buildSpeedLines();
    scene.add(speedLines);
    window.renderFrame3D(0);
    return;
  }

  // Space battle presets (orbital_patrol, dreadnought_reveal, swarm_launch, space_dogfight)
  scene.fog = null;
  const sun = new THREE.DirectionalLight(0xfff7ed, 2.1);
  sun.position.set(18, 22, 16);
  scene.add(sun);

  const earthBounce = new THREE.DirectionalLight(0x38bdf8, 1.15);
  earthBounce.position.set(0, -18, 8);
  scene.add(earthBounce);

  const rim = new THREE.DirectionalLight(0xd946ef, currentPreset === 'orbital_patrol' ? 0.3 : 1.5);
  rim.position.set(-16, 6, -20);
  scene.add(rim);

  scene.add(new THREE.AmbientLight(0x334155, 0.85));

  const env = buildOrbitalEnvironment();
  earthGroup = env.earth;
  starPoints = env.stars;
  scene.add(earthGroup);
  scene.add(starPoints);

  // Try loading real cel-shaded .glb models from /assets3d/ (falls back to procedural Heavy Metal ships)
  const heroGlbUrl = cfg.models?.hero ?? '/assets3d/valkyrie.glb';
  const dreadGlbUrl = cfg.models?.dreadnought ?? '/assets3d/dreadnought.glb';

  const loadedHero = await loadToonGlb(heroGlbUrl, {
    targetLength: 4.8,
    baseColor: 0x3b4d6b,
    emissive: 0x0f172a,
    emissiveIntensity: 0.25,
    outlineThickness: 0.045,
    yawOffset: -Math.PI / 2,
  });
  if (loadedHero) {
    // Attach twin glowing cyan ion thruster plumes to the rear of the .glb starfighter
    const flameMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.92 });
    for (const side of [-1, 1]) {
      const flame = new THREE.Mesh(new THREE.ConeGeometry(0.18, 1.8, 8), flameMat);
      flame.rotation.x = Math.PI / 2;
      flame.position.set(side * 0.36, -0.05, 2.75);
      loadedHero.add(flame);
      heroThrusters.push(flame);
    }
    heroShip = loadedHero;
  } else {
    const h = buildStarfighter(0xf59e0b);
    heroShip = h.group;
    heroThrusters.push(...h.thrusters);
  }
  scene.add(heroShip);

  if (currentPreset === 'orbital_patrol') {
    const loadedWing = await loadToonGlb(heroGlbUrl, {
      targetLength: 4.4,
      baseColor: 0x2a526e,
      emissive: 0x082f49,
      emissiveIntensity: 0.25,
      outlineThickness: 0.042,
      yawOffset: -Math.PI / 2,
    });
    if (loadedWing) {
      const flameMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.92 });
      for (const side of [-1, 1]) {
        const flame = new THREE.Mesh(new THREE.ConeGeometry(0.16, 1.6, 8), flameMat);
        flame.rotation.x = Math.PI / 2;
        flame.position.set(side * 0.34, -0.05, 2.55);
        loadedWing.add(flame);
        heroThrusters.push(flame);
      }
      wingmanShip = loadedWing;
    } else {
      const w = buildStarfighter(0x22d3ee);
      wingmanShip = w.group;
      heroThrusters.push(...w.thrusters);
    }
    scene.add(wingmanShip);
  }

  if (currentPreset === 'dreadnought_reveal' || currentPreset === 'swarm_launch' || currentPreset === 'space_dogfight') {
    const loadedDread = await loadToonGlb(dreadGlbUrl, {
      targetLength: 30,
      baseColor: 0x1b1d36,
      emissive: 0x3b0764,
      emissiveIntensity: 0.45,
      outlineThickness: 0.16,
    });
    if (loadedDread) {
      const veinMat = new THREE.MeshBasicMaterial({ color: 0xd946ef });
      const core = new THREE.Mesh(new THREE.SphereGeometry(2.3, 14, 12), veinMat);
      core.position.set(0, -1.2, 13.8);
      loadedDread.add(core);
      dreadnought = loadedDread;
      dreadnoughtVeins = veinMat;
    } else {
      const d = buildDreadnought();
      dreadnought = d.group;
      dreadnoughtVeins = d.veinMat;
    }
    scene.add(dreadnought);
  }

  if (currentPreset === 'swarm_launch' || currentPreset === 'space_dogfight') {
    const count = currentPreset === 'swarm_launch' ? 22 : 12;
    for (let i = 0; i < count; i++) {
      const dm = buildDrone();
      scene.add(dm);
      drones.push({
        mesh: dm,
        phase: (i / count) * Math.PI * 2,
        laneX: ((i % 5) - 2) * 3.8 + Math.sin(i * 2.1) * 1.4,
        laneY: ((Math.floor(i / 5) % 3) - 1) * 2.4 + Math.cos(i * 1.7) * 0.9,
        speed: 14 + (i % 4) * 3.5,
        offsetZ: -12 - i * 2.8,
      });
    }

    // Plasma laser bolts (violet enemy fire + cyan Valkyrie cannon fire)
    for (let i = 0; i < 16; i++) {
      const isHeroBolt = i < 6;
      const bMat = new THREE.MeshBasicMaterial({ color: isHeroBolt ? 0x38bdf8 : 0xe879f9 });
      const bMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.8, 6), bMat);
      bMesh.rotation.x = Math.PI / 2;
      scene.add(bMesh);
      bolts.push({
        mesh: bMesh,
        startX: isHeroBolt ? (i % 2 === 0 ? -1.1 : 1.1) : ((i % 5) - 2) * 3.2,
        startY: isHeroBolt ? -0.15 : ((i % 3) - 1) * 2.1,
        startZ: isHeroBolt ? -2 : -42,
        vx: isHeroBolt ? 0 : Math.sin(i) * 1.4,
        vy: isHeroBolt ? 0 : Math.cos(i) * 0.8,
        vz: isHeroBolt ? -42 : 36,
        period: isHeroBolt ? 0.85 : 1.15,
        phase: (i * 0.23) % 1.0,
      });
    }

    speedLines = buildSpeedLines();
    scene.add(speedLines);
  }

  window.renderFrame3D(0);
};

window.renderFrame3D = (tSec: number) => {
  if (!renderer || !scene || !camera) return;
  const u = Math.max(0, Math.min(1, tSec / currentDur));

  if (currentPreset === 'train_chase') {
    // Roaring midnight express hurtling along moonlit rails!
    const speed = 38;
    for (const s of trainScrollMeshes) {
      const z = ((s.baseZ + tSec * speed + s.span) % s.span) - s.span * 0.55;
      s.mesh.position.z = z;
    }
    if (trainGroup) {
      trainGroup.position.set(Math.sin(tSec * 14) * 0.05, Math.abs(Math.sin(tSec * 22)) * 0.08, 0);
      trainGroup.rotation.z = Math.sin(tSec * 4.2) * 0.018;
    }
    for (const p of steamPuffs) {
      const pt = (tSec * 1.15 + p.phase) % 1.0;
      p.mesh.position.set(p.driftX * pt * 3.5, 4.3 + pt * 5.2, -4.1 + pt * 18.5);
      p.mesh.scale.setScalar(0.6 + pt * 2.2);
    }
    for (const sp of railSparks) {
      const st = (tSec * 2.4 + sp.phase) % 1.0;
      sp.mesh.position.set(sp.side * (1.2 + st * 1.6), 0.25 + Math.sin(st * Math.PI) * 1.1, -3.5 + st * 14.0);
    }
    // Dynamic sweeping low-angle camera gliding past the roaring steam locomotive
    camera.position.set(7.8 - u * 4.2, 2.8 + Math.sin(tSec * 1.4) * 0.45, -11.5 + u * 15.0);
    camera.lookAt(0, 2.3, -1.5 + u * 5.0);
    if (speedLines) speedLines.position.z = (tSec * 45) % 25;
    renderer.render(scene, camera);
    return;
  }

  if (currentPreset === 'dbz_powerup' || currentPreset === 'dbz_flash_clash' || currentPreset === 'dbz_beam_clash') {
    // Animate roaring ki auras, crackling lightning, and levitating boulders
    const auraPulse = 0.88 + 0.25 * Math.sin(tSec * 36);
    for (const f of [fighterA, fighterB]) {
      if (!f) continue;
      f.auraOuter.scale.set(auraPulse, 0.9 + 0.3 * Math.cos(tSec * 28), auraPulse);
      f.auraOuter.rotation.y = tSec * 7.5;
      f.auraInner.scale.set(0.95 + 0.2 * Math.cos(tSec * 42), 1.0 + 0.25 * Math.sin(tSec * 34), 0.95);
      f.auraInner.rotation.y = -tSec * 10;
    }
    for (let i = 0; i < lightningArcs.length; i++) {
      lightningArcs[i].rotation.y = Math.floor(tSec * 18) * 1.7 + i;
      lightningArcs[i].visible = ((Math.floor(tSec * 24) + i) % 3) !== 0;
    }
    for (const r of floatingRocks) {
      r.mesh.position.set(
        r.baseX + Math.sin(tSec * 1.4 + r.phase) * 0.35,
        r.baseY + ((tSec * r.speed + r.phase) % 5.5),
        r.baseZ + Math.cos(tSec * 1.2 + r.phase) * 0.35
      );
      r.mesh.rotation.set(tSec * 1.2 + r.phase, tSec * 0.9, 0);
    }

    if (currentPreset === 'dbz_powerup') {
      if (fighterA) {
        fighterA.root.position.set(-2.6, 0.6 + Math.sin(tSec * 3.5) * 0.35, 0);
        fighterA.root.rotation.y = Math.PI / 2;
        // Arms clenched & raised in explosive power-up roar!
        fighterA.leftArm.rotation.set(-0.6, 0, -2.4);
        fighterA.rightArm.rotation.set(-0.6, 0, 2.4);
        fighterA.auraOuter.scale.multiplyScalar(1.35 + u * 0.45);
      }
      if (fighterB) {
        fighterB.root.position.set(5.2, 1.4 + Math.cos(tSec * 2.2) * 0.25, -1.5);
        fighterB.root.rotation.y = -Math.PI / 2;
        fighterB.leftArm.rotation.set(-0.4, 0, 0.35);
        fighterB.rightArm.rotation.set(-0.4, 0, -0.35);
      }
      // Dramatic 360-style orbiting power-up camera with subtle rumble
      const angle = -0.55 + u * 1.75;
      const shake = (0.04 + u * 0.1) * Math.sin(tSec * 45);
      camera.position.set(
        -2.6 + Math.sin(angle) * (8.5 - u * 1.8) + shake,
        0.5 + u * 1.6 + shake,
        Math.cos(angle) * (8.5 - u * 1.8)
      );
      camera.lookAt(-1.4, 0.9, 0);
    } else if (currentPreset === 'dbz_flash_clash') {
      // High-speed DBZ vanish-and-impact shockwave exchange across 6 sky positions!
      const clashes = [
        [0, 1.5, 0],
        [-4.2, 3.6, -2.5],
        [4.5, 2.2, -1.0],
        [-2.0, 4.8, 1.5],
        [3.2, 0.4, 2.0],
        [0.0, 2.6, -0.5],
      ];
      const stepF = u * clashes.length;
      const idx = Math.min(clashes.length - 1, Math.floor(stepF));
      const localU = stepF - idx;
      const [cx, cy, cz] = clashes[idx];

      if (fighterA && fighterB) {
        const sep = 1.15 + localU * 1.4;
        fighterA.root.position.set(cx - sep, cy, cz);
        fighterA.root.rotation.y = Math.PI / 2;
        fighterA.rightArm.rotation.set(-1.55, 0, 0.2);
        fighterA.leftArm.rotation.set(-0.5, 0, -0.8);

        fighterB.root.position.set(cx + sep, cy + 0.15, cz);
        fighterB.root.rotation.y = -Math.PI / 2;
        fighterB.leftArm.rotation.set(-1.55, 0, -0.2);
        fighterB.rightArm.rotation.set(-0.5, 0, 0.8);
      }
      if (flashBurst) {
        flashBurst.position.set(cx, cy + 0.4, cz);
        flashBurst.rotation.set(tSec * 12, tSec * 15, 0);
        const s = Math.max(0.01, (1 - localU) * 1.9);
        flashBurst.scale.setScalar(s);
      }
      if (shockRing) {
        shockRing.position.set(cx, cy + 0.4, cz);
        shockRing.lookAt(camera.position);
        shockRing.scale.setScalar(0.5 + localU * 3.8);
      }
      const shakeX = Math.sin(tSec * 52) * (1 - localU) * 0.55;
      const shakeY = Math.cos(tSec * 47) * (1 - localU) * 0.45;
      camera.position.set(cx * 0.35 + shakeX, cy * 0.45 + 1.2 + shakeY, 11.5 - u * 1.5);
      camera.lookAt(cx * 0.7, cy, cz);
    } else {
      // dbz_beam_clash: Massive Kamehameha vs. Void Cannon beam struggle!
      const leftX = -7.8;
      const rightX = 7.8;
      // Clash point slides back and forth before Hero surges forward in the finale!
      const clashX = Math.sin(u * Math.PI * 2.4) * 1.6 + Math.pow(u, 2.5) * 4.2;

      if (fighterA) {
        fighterA.root.position.set(leftX, 1.0, 0);
        fighterA.root.rotation.y = Math.PI / 2;
        // Both arms thrust straight forward into the Kamehameha beam!
        fighterA.leftArm.rotation.set(-1.55, 0.25, 0);
        fighterA.rightArm.rotation.set(-1.55, -0.25, 0);
      }
      if (fighterB) {
        fighterB.root.position.set(rightX, 1.0, 0);
        fighterB.root.rotation.y = -Math.PI / 2;
        fighterB.leftArm.rotation.set(-1.55, 0.25, 0);
        fighterB.rightArm.rotation.set(-1.55, -0.25, 0);
      }
      if (beamA) {
        const lenA = Math.max(0.5, clashX - (leftX + 1.0));
        beamA.position.set(leftX + 1.0 + lenA / 2, 1.55, 0);
        const pulseA = 1.0 + 0.18 * Math.sin(tSec * 40);
        beamA.scale.set(lenA, pulseA * (1 + u * 0.25), pulseA * (1 + u * 0.25));
      }
      if (beamB) {
        const lenB = Math.max(0.5, (rightX - 1.0) - clashX);
        beamB.position.set(clashX + lenB / 2, 1.55, 0);
        const pulseB = 1.0 + 0.18 * Math.cos(tSec * 37);
        beamB.scale.set(lenB, pulseB, pulseB);
      }
      if (clashSphere) {
        clashSphere.position.set(clashX, 1.55, 0);
        const s = 1.0 + 0.22 * Math.sin(tSec * 32) + Math.pow(u, 3) * 1.4;
        clashSphere.scale.setScalar(s);
        clashSphere.rotation.y = tSec * 8;
      }
      const shakeX = Math.sin(tSec * 48) * (0.14 + u * 0.22);
      const shakeY = Math.cos(tSec * 43) * (0.12 + u * 0.18);
      camera.position.set(clashX * 0.25 - 1.5 + u * 3.0 + shakeX, 2.2 + shakeY, 13.5 - u * 2.5);
      camera.lookAt(clashX * 0.6, 1.4, 0);
    }

    if (speedLines) speedLines.position.z = (tSec * 42) % 25;
    renderer.render(scene, camera);
    return;
  }

  // Animate Earth slow rotation & thruster flicker (space presets)
  if (earthGroup) {
    earthGroup.rotation.y = tSec * 0.018;
    earthGroup.rotation.z = -0.12 + u * 0.06;
  }
  const flicker = 0.88 + 0.28 * Math.sin(tSec * 42);
  for (const th of heroThrusters) {
    th.scale.set(1, flicker, 1);
  }
  if (dreadnoughtVeins) {
    const pulse = 0.55 + 0.45 * Math.sin(tSec * 5.2);
    dreadnoughtVeins.color.setRGB(0.65 + 0.35 * pulse, 0.12 + 0.18 * pulse, 0.82 + 0.18 * pulse);
  }

  if (currentPreset === 'orbital_patrol') {
    // Graceful orbital flyby past glowing Earth horizon
    if (heroShip) {
      heroShip.position.set(-2.5 + u * 5.2, 0.8 + Math.sin(tSec * 1.3) * 0.35, 2.5 - u * 7.5);
      heroShip.rotation.set(-0.06, -0.22 + u * 0.15, -0.35 + Math.sin(tSec * 1.1) * 0.18);
    }
    if (wingmanShip) {
      wingmanShip.position.set(-6.2 + u * 5.6, -0.3 + Math.cos(tSec * 1.5) * 0.3, 5.2 - u * 7.2);
      wingmanShip.rotation.set(-0.04, -0.2, -0.25 + Math.cos(tSec * 1.1) * 0.14);
    }
    camera.position.set(4.5 - u * 6.5, 2.6 - u * 0.8, 9.5 - u * 2.0);
    camera.lookAt(heroShip ? heroShip.position : new THREE.Vector3(0, 0, -2));
  } else if (currentPreset === 'dreadnought_reveal') {
    // Colossal alien dreadnought looming out of deep space as Valkyrie banks in foreground
    if (dreadnought) {
      dreadnought.position.set(1.5 - u * 2.5, 3.8 - u * 1.2, -46 + u * 14);
      dreadnought.rotation.set(0.18, -0.28 + u * 0.14, 0.06);
    }
    if (heroShip) {
      heroShip.position.set(-3.2 + u * 2.0, -1.3 + Math.sin(tSec * 1.8) * 0.25, 3.8 - u * 2.5);
      heroShip.rotation.set(0.12, -0.18, 0.32 - u * 0.25);
    }
    camera.position.set(-4.8 + u * 3.2, -0.8 + u * 1.2, 10.5 - u * 2.2);
    camera.lookAt(0, 1.5, -22);
  } else if (currentPreset === 'swarm_launch') {
    // Dreadnought overhead unleashing hundreds of razor-winged drones toward Earth
    if (dreadnought) {
      dreadnought.position.set(0, 6.5, -38 + u * 5);
      dreadnought.rotation.set(0.26, Math.sin(tSec * 0.4) * 0.08, 0);
    }
    if (heroShip) {
      heroShip.position.set(-4.5 + u * 3.8, -1.6 + Math.sin(tSec * 2.4) * 0.4, 2.0 - u * 3.0);
      heroShip.rotation.set(0.14, -0.32, 0.55 - u * 0.4);
    }
    for (const d of drones) {
      const z = ((d.offsetZ + tSec * d.speed + 60) % 72) - 44;
      d.mesh.position.set(
        d.laneX + Math.sin(tSec * 2.8 + d.phase) * 1.2,
        d.laneY + Math.cos(tSec * 2.2 + d.phase) * 0.8 + (z < -20 ? 3.5 : 0),
        z
      );
      d.mesh.rotation.set(0.12, 0, Math.sin(tSec * 4 + d.phase) * 0.65);
    }
    camera.position.set(3.5 - u * 5.0, -1.2 + u * 2.2, 11.5);
    camera.lookAt(0, 1.2, -16);
  } else {
    // space_dogfight: High-G inverted barrel-roll through crisscrossing violet plasma fire!
    if (dreadnought) {
      dreadnought.position.set(4, 5.5, -52 + u * 10);
      dreadnought.rotation.set(0.22, -0.35, 0.08);
    }
    if (heroShip) {
      const roll = Math.sin(u * Math.PI * 1.6) * 2.4;
      heroShip.position.set(Math.sin(tSec * 2.2) * 2.6, Math.cos(tSec * 1.8) * 1.1, 0.5 - u * 2.5);
      heroShip.rotation.set(Math.cos(tSec * 2.0) * 0.14, -Math.cos(tSec * 2.2) * 0.28, roll);
    }
    for (const d of drones) {
      const z = ((d.offsetZ + tSec * (d.speed * 1.35) + 60) % 68) - 42;
      d.mesh.position.set(
        d.laneX + Math.sin(tSec * 3.5 + d.phase) * 2.1,
        d.laneY + Math.cos(tSec * 2.9 + d.phase) * 1.3,
        z
      );
      d.mesh.rotation.set(0, 0, Math.sin(tSec * 5.5 + d.phase) * 0.9);
    }
    // Dynamic chase camera with subtle combat shake!
    const shakeX = Math.sin(tSec * 31) * 0.11;
    const shakeY = Math.cos(tSec * 27) * 0.09;
    const hx = heroShip ? heroShip.position.x : 0;
    const hy = heroShip ? heroShip.position.y : 0;
    camera.position.set(hx * 0.55 + 1.8 - u * 3.6 + shakeX, hy * 0.5 + 1.4 + shakeY, 8.2 - u * 1.2);
    camera.lookAt(hx * 0.6, hy * 0.6, -10);
  }

  // Animate plasma tracer bolts
  for (const b of bolts) {
    const bt = ((tSec / b.period + b.phase) % 1.0) * b.period;
    const ox = b.vz < 0 && heroShip ? heroShip.position.x + b.startX : b.startX;
    const oy = b.vz < 0 && heroShip ? heroShip.position.y + b.startY : b.startY;
    const oz = b.vz < 0 && heroShip ? heroShip.position.z + b.startZ : b.startZ;
    b.mesh.position.set(ox + b.vx * bt, oy + b.vy * bt, oz + b.vz * bt);
  }

  if (speedLines) {
    speedLines.position.z = (tSec * 38) % 25;
  }

  renderer.render(scene, camera);
};

window.__stage3dReady = true;
