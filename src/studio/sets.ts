/**
 * Procedural sets + lighting presets.
 *
 * Sets are data-driven (sets/*.json) and built from Three.js primitives with
 * decent materials. Lighting presets provide soft-shadowed looks that suit
 * different moods. Everything is generated at runtime — no external models.
 */
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Set data types (mirror sets/*.json)
// ---------------------------------------------------------------------------
export interface SetProp {
  type: string;
  pos: [number, number, number];
  rot?: [number, number, number];
  scale?: [number, number, number];
  color?: string;
  /** Optional screenshot/image URL to display on screens (tv / monitor). */
  image?: string;
}

export interface SetDef {
  id: string;
  name: string;
  outdoor?: boolean;
  skyColor?: string;
  wallHeight?: number;
  wallMetalness?: number;
  floor?: { color: string; roughness?: number; metalness?: number };
  ceiling?: { color: string; y?: number; roughness?: number; metalness?: number };
  walls?: {
    back?: { color: string; z?: number };
    left?: { color: string; x?: number };
    right?: { color: string; x?: number };
  };
  props?: SetProp[];
  defaultLighting?: LightingPresetName;
}

export const PROP_CATALOG = [
  'desk', 'monitor', 'mug', 'donutbox', 'chair', 'plant', 'window', 'couch', 'table',
  'lamp', 'tv', 'bookshelf', 'counter', 'fridge', 'stove', 'streetlamp', 'crate',
  'elevator_doors', 'button_panel', 'floor_display', 'handrail', 'ceiling_light',
  'whiteboard', 'water_cooler', 'coffee_counter', 'hospital_bed',
  'tree', 'bush', 'flower_bed', 'sidewalk', 'road', 'park_bench', 'fire_hydrant',
  'building_facade', 'traffic_cone', 'barricade', 'sign_post', 'trash_can',
  'car', 'police_car', 'fire_truck', 'truck',
] as const;

export type LightingPresetName = 'sitcom' | 'moody' | 'sunny' | 'night' | 'neon';
export const LIGHTING_PRESETS: LightingPresetName[] = ['sitcom', 'moody', 'sunny', 'night', 'neon'];

const setCache = new Map<string, SetDef>();

export async function loadSetDef(id: string): Promise<SetDef> {
  const cached = setCache.get(id);
  if (cached) return cached;
  const res = await fetch(`/sets/${id}.json`);
  if (!res.ok) throw new Error(`set ${id}: HTTP ${res.status}`);
  const def = (await res.json()) as SetDef;
  setCache.set(id, def);
  return def;
}

export async function listSets(): Promise<Array<{ id: string; name: string }>> {
  try {
    const res = await fetch('/api/sets');
    if (res.ok) {
      const data = (await res.json()) as { sets?: Array<{ id: string; name: string }> };
      if (Array.isArray(data.sets) && data.sets.length > 0) return data.sets;
    }
  } catch {
    // fall through to static list
  }
  const ids = [
    'office_day', 'elevator', 'sidewalk_day', 'park_day', 'construction_site',
    'coffee_shop', 'living_room', 'kitchen', 'street_night', 'void',
  ];
  const out: Array<{ id: string; name: string }> = [];
  for (const id of ids) {
    try {
      const def = await loadSetDef(id);
      out.push({ id: def.id, name: def.name });
    } catch {
      // skip missing sets
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Material helpers
// ---------------------------------------------------------------------------
function mat(color: string, roughness = 0.85, metalness = 0.0): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness, metalness });
}

function box(w: number, h: number, d: number, material: THREE.Material): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function cyl(rt: number, rb: number, h: number, material: THREE.Material, seg = 20): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), material);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

// ---------------------------------------------------------------------------
// Prop builders. Each returns a Group positioned at the origin; the caller
// places it. Dimensions are in meters, y-up, sitting on the floor (y=0).
// ---------------------------------------------------------------------------
type PropBuilder = (p: SetProp) => THREE.Group;

const propBuilders: Record<string, PropBuilder> = {
  desk(p) {
    const g = new THREE.Group();
    const wood = mat(p.color ?? '#7a5c3e', 0.7);
    const top = box(1.6, 0.06, 0.8, wood);
    top.position.y = 0.75;
    g.add(top);
    const legMat = mat('#3a3a42', 0.6, 0.3);
    for (const [x, z] of [[-0.72, -0.32], [0.72, -0.32], [-0.72, 0.32], [0.72, 0.32]] as const) {
      const leg = box(0.06, 0.75, 0.06, legMat);
      leg.position.set(x, 0.375, z);
      g.add(leg);
    }
    return g;
  },

  monitor(p) {
    const g = new THREE.Group();
    const frame = mat('#1c1c22', 0.5, 0.4);
    let screenMat: THREE.MeshStandardMaterial;
    if (p.image) {
      const tex = new THREE.TextureLoader().load(p.image);
      tex.colorSpace = THREE.SRGBColorSpace;
      screenMat = new THREE.MeshStandardMaterial({
        map: tex,
        emissive: new THREE.Color('#ffffff'),
        emissiveMap: tex,
        emissiveIntensity: 0.85,
        roughness: 0.25,
      });
    } else {
      screenMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color('#0a0a12'),
        emissive: new THREE.Color('#3a7bd5'),
        emissiveIntensity: 0.9,
        roughness: 0.3,
      });
    }
    const stand = box(0.06, 0.25, 0.06, frame);
    stand.position.y = 0.125;
    g.add(stand);
    const base = box(0.3, 0.03, 0.2, frame);
    base.position.y = 0.015;
    g.add(base);
    const screen = box(0.62, 0.38, 0.04, frame);
    screen.position.y = 0.42;
    g.add(screen);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(0.56, 0.32), screenMat);
    panel.position.set(0, 0.42, 0.021);
    g.add(panel);
    return g;
  },

  mug(p) {
    const g = new THREE.Group();
    const body = cyl(0.045, 0.04, 0.1, mat(p.color ?? '#c0392b', 0.6));
    body.position.y = 0.05;
    g.add(body);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.03, 0.008, 8, 16), mat(p.color ?? '#c0392b', 0.6));
    handle.position.set(0.05, 0.05, 0);
    handle.rotation.y = Math.PI / 2;
    handle.castShadow = true;
    g.add(handle);
    return g;
  },

  donutbox(p) {
    const g = new THREE.Group();
    const pink = mat(p.color ?? '#e8a0b4', 0.7);
    const base = box(0.3, 0.06, 0.22, pink);
    base.position.y = 0.03;
    g.add(base);
    const lid = box(0.3, 0.03, 0.22, mat('#f0b8c8', 0.6));
    lid.position.y = 0.075;
    lid.rotation.x = -0.25;
    lid.position.z = -0.02;
    g.add(lid);
    // a donut inside
    const donut = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.025, 10, 20), mat('#d98f4e', 0.8));
    donut.rotation.x = -Math.PI / 2;
    donut.position.y = 0.075;
    donut.castShadow = true;
    g.add(donut);
    return g;
  },

  chair(p) {
    const g = new THREE.Group();
    const seatMat = mat(p.color ?? '#2c2c34', 0.7);
    const seat = box(0.45, 0.05, 0.45, seatMat);
    seat.position.y = 0.45;
    g.add(seat);
    const back = box(0.45, 0.5, 0.05, seatMat);
    back.position.set(0, 0.72, -0.2);
    g.add(back);
    const legMat = mat('#1a1a20', 0.5, 0.4);
    for (const [x, z] of [[-0.19, -0.19], [0.19, -0.19], [-0.19, 0.19], [0.19, 0.19]] as const) {
      const leg = box(0.04, 0.45, 0.04, legMat);
      leg.position.set(x, 0.225, z);
      g.add(leg);
    }
    return g;
  },

  plant(p) {
    const g = new THREE.Group();
    const pot = cyl(0.14, 0.11, 0.24, mat(p.color ?? '#a0522d', 0.8));
    pot.position.y = 0.12;
    g.add(pot);
    const leafMat = mat('#3a7d44', 0.9);
    for (let i = 0; i < 5; i++) {
      const leaf = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.5, 6), leafMat);
      const a = (i / 5) * Math.PI * 2;
      leaf.position.set(Math.cos(a) * 0.08, 0.45, Math.sin(a) * 0.08);
      leaf.rotation.set(Math.sin(a) * 0.4, 0, Math.cos(a) * 0.4);
      leaf.castShadow = true;
      g.add(leaf);
    }
    return g;
  },

  window(p) {
    const g = new THREE.Group();
    const frame = mat('#e8e8e8', 0.6);
    const glass = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#aee1ff'),
      emissive: new THREE.Color('#bfe8ff'),
      emissiveIntensity: 0.7,
      roughness: 0.1,
    });
    const pane = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.1), glass);
    g.add(pane);
    const fT = box(1.7, 0.06, 0.06, frame); fT.position.y = 0.58; g.add(fT);
    const fB = box(1.7, 0.06, 0.06, frame); fB.position.y = -0.58; g.add(fB);
    const fL = box(0.06, 1.1, 0.06, frame); fL.position.x = -0.83; g.add(fL);
    const fR = box(0.06, 1.1, 0.06, frame); fR.position.x = 0.83; g.add(fR);
    const fM = box(0.04, 1.1, 0.04, frame); g.add(fM);
    return g;
  },

  couch(p) {
    const g = new THREE.Group();
    const c = mat(p.color ?? '#5a6e8a', 0.9);
    const base = box(1.8, 0.35, 0.8, c);
    base.position.y = 0.25;
    g.add(base);
    const back = box(1.8, 0.5, 0.2, c);
    back.position.set(0, 0.6, -0.3);
    g.add(back);
    for (const x of [-0.8, 0.8]) {
      const arm = box(0.2, 0.5, 0.8, c);
      arm.position.set(x, 0.45, 0);
      g.add(arm);
    }
    for (const x of [-0.45, 0.45]) {
      const cushion = box(0.8, 0.12, 0.7, mat('#6a7e9a', 0.95));
      cushion.position.set(x, 0.48, 0.02);
      g.add(cushion);
    }
    return g;
  },

  coffee_table(p) {
    const g = new THREE.Group();
    const wood = mat(p.color ?? '#6b4f35', 0.6);
    const top = box(0.9, 0.05, 0.5, wood);
    top.position.y = 0.42;
    g.add(top);
    const legMat = mat('#2a2a30', 0.5, 0.3);
    for (const [x, z] of [[-0.38, -0.18], [0.38, -0.18], [-0.38, 0.18], [0.38, 0.18]] as const) {
      const leg = box(0.04, 0.42, 0.04, legMat);
      leg.position.set(x, 0.21, z);
      g.add(leg);
    }
    return g;
  },

  lamp(p) {
    const g = new THREE.Group();
    const pole = cyl(0.02, 0.02, 1.3, mat('#2a2a30', 0.5, 0.5));
    pole.position.y = 0.65;
    g.add(pole);
    const baseD = cyl(0.15, 0.18, 0.04, mat('#2a2a30', 0.5, 0.5));
    baseD.position.y = 0.02;
    g.add(baseD);
    const shade = cyl(0.12, 0.2, 0.25, new THREE.MeshStandardMaterial({
      color: new THREE.Color('#f5e6c8'), emissive: new THREE.Color('#ffdca8'), emissiveIntensity: 0.8, roughness: 0.9,
    }));
    shade.position.y = 1.35;
    g.add(shade);
    const bulb = new THREE.PointLight(0xffdca8, 8, 4, 2);
    bulb.position.y = 1.3;
    bulb.castShadow = true;
    bulb.shadow.mapSize.set(512, 512);
    g.add(bulb);
    return g;
  },

  rug(p) {
    const g = new THREE.Group();
    const rug = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, 0.02, 32), mat(p.color ?? '#7a4a4a', 0.98));
    rug.position.y = 0.01;
    rug.receiveShadow = true;
    g.add(rug);
    return g;
  },

  tv(p) {
    const g = new THREE.Group();
    const frame = mat('#101014', 0.4, 0.5);
    const screen = box(1.3, 0.75, 0.06, frame);
    g.add(screen);
    let panelMat: THREE.MeshStandardMaterial;
    if (p.image) {
      const tex = new THREE.TextureLoader().load(p.image);
      tex.colorSpace = THREE.SRGBColorSpace;
      panelMat = new THREE.MeshStandardMaterial({
        map: tex,
        emissive: new THREE.Color('#ffffff'),
        emissiveMap: tex,
        emissiveIntensity: 0.75,
        roughness: 0.25,
      });
    } else {
      panelMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color('#05050a'), emissive: new THREE.Color('#2244aa'), emissiveIntensity: 0.5, roughness: 0.2,
      });
    }
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.65), panelMat);
    panel.position.z = 0.031;
    g.add(panel);
    return g;
  },

  bookshelf(p) {
    const g = new THREE.Group();
    const wood = mat(p.color ?? '#5c4632', 0.8);
    const frame = box(0.9, 1.8, 0.3, wood);
    frame.position.y = 0.9;
    g.add(frame);
    const bookColors = ['#a33', '#3a7', '#37a', '#a73', '#73a'];
    for (let shelf = 0; shelf < 3; shelf++) {
      const y = 0.4 + shelf * 0.5;
      const plank = box(0.82, 0.03, 0.26, mat('#4a3826', 0.8));
      plank.position.set(0, y, 0.02);
      g.add(plank);
      for (let b = 0; b < 6; b++) {
        const book = box(0.09, 0.3, 0.18, mat(bookColors[(shelf * 6 + b) % bookColors.length], 0.9));
        book.position.set(-0.33 + b * 0.13, y + 0.17, 0.02);
        g.add(book);
      }
    }
    return g;
  },

  counter(p) {
    const g = new THREE.Group();
    const base = box(2.4, 0.85, 0.7, mat(p.color ?? '#8a8f98', 0.7));
    base.position.y = 0.425;
    g.add(base);
    const top = box(2.5, 0.05, 0.75, mat('#d8d8d8', 0.3));
    top.position.y = 0.875;
    g.add(top);
    return g;
  },

  fridge(p) {
    const g = new THREE.Group();
    const body = box(0.7, 1.7, 0.65, mat(p.color ?? '#cfd4da', 0.4, 0.5));
    body.position.y = 0.85;
    g.add(body);
    const handle = box(0.03, 0.5, 0.03, mat('#888', 0.3, 0.8));
    handle.position.set(0.25, 1.0, 0.34);
    g.add(handle);
    return g;
  },

  table(p) {
    const g = new THREE.Group();
    const top = cyl(0.5, 0.5, 0.05, mat(p.color ?? '#8a6a4a', 0.6), 24);
    top.position.y = 0.72;
    g.add(top);
    const leg = cyl(0.04, 0.06, 0.72, mat('#2a2a30', 0.5, 0.4));
    leg.position.y = 0.36;
    g.add(leg);
    const baseD = cyl(0.25, 0.25, 0.03, mat('#2a2a30', 0.5, 0.4));
    baseD.position.y = 0.015;
    g.add(baseD);
    return g;
  },

  streetlight(p) {
    const g = new THREE.Group();
    const pole = cyl(0.05, 0.07, 3.2, mat('#3a3d44', 0.6, 0.5));
    pole.position.y = 1.6;
    g.add(pole);
    const arm = box(0.6, 0.06, 0.06, mat('#3a3d44', 0.6, 0.5));
    arm.position.set(0.3, 3.15, 0);
    g.add(arm);
    const lampHead = box(0.3, 0.1, 0.15, new THREE.MeshStandardMaterial({
      color: new THREE.Color('#222'), emissive: new THREE.Color('#ffcf8a'), emissiveIntensity: 1.4,
    }));
    lampHead.position.set(0.55, 3.1, 0);
    g.add(lampHead);
    const light = new THREE.PointLight(0xffcf8a, 20, 8, 2);
    light.position.set(0.55, 3.0, 0);
    light.castShadow = true;
    light.shadow.mapSize.set(512, 512);
    g.add(light);
    return g;
  },

  bench(p) {
    const g = new THREE.Group();
    const wood = mat(p.color ?? '#6a4f38', 0.8);
    const seat = box(1.4, 0.06, 0.4, wood);
    seat.position.y = 0.45;
    g.add(seat);
    const back = box(1.4, 0.35, 0.05, wood);
    back.position.set(0, 0.75, -0.18);
    g.add(back);
    const legMat = mat('#2a2d33', 0.6, 0.4);
    for (const x of [-0.6, 0.6]) {
      const leg = box(0.06, 0.45, 0.35, legMat);
      leg.position.set(x, 0.225, 0);
      g.add(leg);
    }
    return g;
  },

  crate(p) {
    const g = new THREE.Group();
    const crate = box(0.5, 0.5, 0.5, mat(p.color ?? '#7a5c3e', 0.9));
    crate.position.y = 0.25;
    g.add(crate);
    return g;
  },

  building(p) {
    const g = new THREE.Group();
    const b = box(2.2, 4.5, 1.2, mat(p.color ?? '#20242c', 0.9));
    b.position.y = 2.25;
    g.add(b);
    // lit windows
    const winMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#111'), emissive: new THREE.Color('#ffcf8a'), emissiveIntensity: 0.8,
    });
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 3; c++) {
        if (Math.random() < 0.4) continue; // some dark windows
        const w = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.4), winMat);
        w.position.set(-0.6 + c * 0.6, 0.8 + r * 1.0, 0.61);
        g.add(w);
      }
    }
    return g;
  },

  // ---- Elevator & Interior props ----
  elevator_doors(p) {
    const g = new THREE.Group();
    const steel = mat(p.color ?? '#9aa4b2', 0.32, 0.72);
    const frameMat = mat('#47505c', 0.4, 0.65);
    const seamMat = mat('#1a1f26', 0.8, 0.2);
    const topBar = box(1.8, 0.14, 0.12, frameMat);
    topBar.position.set(0, 2.15, 0);
    const leftJam = box(0.12, 2.2, 0.12, frameMat);
    leftJam.position.set(-0.84, 1.1, 0);
    const rightJam = box(0.12, 2.2, 0.12, frameMat);
    rightJam.position.set(0.84, 1.1, 0);
    const leftDoor = box(0.76, 2.08, 0.06, steel);
    leftDoor.position.set(-0.39, 1.04, 0.01);
    const rightDoor = box(0.76, 2.08, 0.06, steel);
    rightDoor.position.set(0.39, 1.04, 0.01);
    const seam = box(0.02, 2.08, 0.07, seamMat);
    seam.position.set(0, 1.04, 0.01);
    g.add(topBar, leftJam, rightJam, leftDoor, rightDoor, seam);
    return g;
  },

  button_panel() {
    const g = new THREE.Group();
    const plate = box(0.24, 0.68, 0.03, mat('#707a88', 0.35, 0.75));
    plate.position.set(0, 1.25, 0);
    g.add(plate);
    const btnOff = new THREE.MeshStandardMaterial({ color: '#d8e0ea', emissive: '#3a4a60', emissiveIntensity: 0.4, roughness: 0.3 });
    const btnLit = new THREE.MeshStandardMaterial({ color: '#ffdd77', emissive: '#ffaa22', emissiveIntensity: 1.2, roughness: 0.2 });
    const btnRed = new THREE.MeshStandardMaterial({ color: '#ef4444', emissive: '#dc2626', emissiveIntensity: 1.0, roughness: 0.3 });
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 2; c++) {
        const b = cyl(0.022, 0.022, 0.015, r === 2 && c === 1 ? btnLit : btnOff, 12);
        b.rotation.x = Math.PI / 2;
        b.position.set(c === 0 ? -0.045 : 0.045, 1.48 - r * 0.09, 0.02);
        g.add(b);
      }
    }
    const alarm = cyl(0.026, 0.026, 0.018, btnRed, 12);
    alarm.rotation.x = Math.PI / 2;
    alarm.position.set(0, 0.99, 0.02);
    g.add(alarm);
    return g;
  },

  floor_display() {
    const g = new THREE.Group();
    const housing = box(0.46, 0.16, 0.05, mat('#181c22', 0.5, 0.4));
    housing.position.set(0, 2.32, 0);
    const led = box(0.32, 0.08, 0.02, new THREE.MeshStandardMaterial({
      color: '#ff5522', emissive: '#ff4411', emissiveIntensity: 1.6, roughness: 0.2,
    }));
    led.position.set(0, 2.32, 0.025);
    g.add(housing, led);
    return g;
  },

  handrail(p) {
    const g = new THREE.Group();
    const chrome = mat(p.color ?? '#c8d2dc', 0.22, 0.88);
    const bar = cyl(0.024, 0.024, 1.9, chrome, 14);
    bar.rotation.z = Math.PI / 2;
    bar.position.set(0, 0.95, 0.07);
    const brL = cyl(0.015, 0.015, 0.08, chrome, 10);
    brL.rotation.x = Math.PI / 2;
    brL.position.set(-0.75, 0.95, 0.03);
    const brR = brL.clone();
    brR.position.x = 0.75;
    g.add(bar, brL, brR);
    return g;
  },

  ceiling_light(p) {
    const g = new THREE.Group();
    const frame = box(1.1, 0.05, 0.65, mat('#3a424d', 0.4, 0.5));
    const panel = box(1.0, 0.03, 0.55, new THREE.MeshStandardMaterial({
      color: p.color ?? '#fff9eb', emissive: p.color ?? '#ffeed2', emissiveIntensity: 1.4, roughness: 0.2,
    }));
    panel.position.y = -0.02;
    g.add(frame, panel);
    return g;
  },

  whiteboard() {
    const g = new THREE.Group();
    const frame = box(1.8, 1.1, 0.05, mat('#505866', 0.4, 0.5));
    frame.position.set(0, 1.55, 0);
    const board = box(1.68, 0.98, 0.03, mat('#f4f6f8', 0.25, 0.05));
    board.position.set(0, 1.55, 0.02);
    const tray = box(1.4, 0.04, 0.08, mat('#667080', 0.4, 0.5));
    tray.position.set(0, 1.0, 0.05);
    g.add(frame, board, tray);
    return g;
  },

  water_cooler() {
    const g = new THREE.Group();
    const base = box(0.38, 0.95, 0.38, mat('#e6eaf0', 0.4, 0.1));
    base.position.y = 0.475;
    const jug = cyl(0.15, 0.15, 0.44, new THREE.MeshStandardMaterial({
      color: '#7dd3fc', roughness: 0.15, metalness: 0.1, transparent: true, opacity: 0.72,
    }), 16);
    jug.position.y = 1.18;
    g.add(base, jug);
    return g;
  },

  coffee_counter(p) {
    const g = new THREE.Group();
    const body = box(2.6, 1.0, 0.78, mat(p.color ?? '#6d4c3d', 0.75));
    body.position.y = 0.5;
    const top = box(2.7, 0.07, 0.86, mat('#e5ddd5', 0.35, 0.05));
    top.position.y = 1.02;
    const espresso = box(0.55, 0.42, 0.38, mat('#333a45', 0.3, 0.7));
    espresso.position.set(-0.6, 1.26, -0.08);
    const pastryCase = box(0.85, 0.36, 0.44, new THREE.MeshStandardMaterial({
      color: '#dbeafe', roughness: 0.15, transparent: true, opacity: 0.45,
    }));
    pastryCase.position.set(0.55, 1.23, 0.02);
    g.add(body, top, espresso, pastryCase);
    return g;
  },

  hospital_bed() {
    const g = new THREE.Group();
    const frame = box(1.0, 0.14, 2.05, mat('#cbd5e1', 0.35, 0.6));
    frame.position.y = 0.55;
    const mattress = box(0.94, 0.18, 1.96, mat('#f8fafc', 0.9));
    mattress.position.y = 0.71;
    const blanket = box(0.96, 0.12, 1.25, mat('#60a5fa', 0.88));
    blanket.position.set(0, 0.76, 0.34);
    const pillow = box(0.58, 0.12, 0.32, mat('#ffffff', 0.92));
    pillow.position.set(0, 0.85, -0.72);
    const headBoard = box(1.0, 0.7, 0.06, mat('#94a3b8', 0.4, 0.5));
    headBoard.position.set(0, 0.85, -1.0);
    g.add(frame, mattress, blanket, pillow, headBoard);
    return g;
  },

  // ---- Outdoors & Nature props ----
  tree(p) {
    const g = new THREE.Group();
    const trunk = cyl(0.14, 0.22, 1.7, mat('#6b4423', 0.92), 10);
    trunk.position.y = 0.85;
    const leafMat = mat(p.color ?? '#2e7d32', 0.85);
    const leafMat2 = mat(p.color ?? '#388e3c', 0.85);
    const c1 = new THREE.Mesh(new THREE.SphereGeometry(0.95, 14, 12), leafMat);
    c1.position.set(0, 2.25, 0);
    c1.castShadow = true;
    const c2 = new THREE.Mesh(new THREE.SphereGeometry(0.72, 12, 10), leafMat2);
    c2.position.set(0.5, 1.95, 0.25);
    c2.castShadow = true;
    const c3 = new THREE.Mesh(new THREE.SphereGeometry(0.68, 12, 10), leafMat2);
    c3.position.set(-0.48, 2.0, -0.2);
    c3.castShadow = true;
    g.add(trunk, c1, c2, c3);
    return g;
  },

  bush(p) {
    const g = new THREE.Group();
    const m = mat(p.color ?? '#357a38', 0.88);
    const s1 = new THREE.Mesh(new THREE.SphereGeometry(0.45, 12, 10), m);
    s1.position.set(0, 0.35, 0);
    const s2 = new THREE.Mesh(new THREE.SphereGeometry(0.36, 12, 10), m);
    s2.position.set(0.32, 0.28, 0.1);
    const s3 = new THREE.Mesh(new THREE.SphereGeometry(0.34, 12, 10), m);
    s3.position.set(-0.3, 0.26, -0.08);
    g.add(s1, s2, s3);
    return g;
  },

  flower_bed(p) {
    const g = new THREE.Group();
    const planter = box(1.5, 0.28, 0.55, mat('#7c5a43', 0.9));
    planter.position.y = 0.14;
    const soil = box(1.38, 0.06, 0.44, mat('#3b281c', 0.95));
    soil.position.y = 0.27;
    g.add(planter, soil);
    const stemMat = mat('#2f7d32', 0.85);
    const colors = p.color ? [p.color, '#fde047', '#f472b6'] : ['#ef4444', '#facc15', '#f472b6', '#a855f7', '#fb923c'];
    for (let i = 0; i < 8; i++) {
      const fx = -0.56 + (i % 4) * 0.37 + (i >= 4 ? 0.12 : -0.05);
      const fz = i >= 4 ? 0.11 : -0.11;
      const stem = cyl(0.015, 0.015, 0.22, stemMat, 6);
      stem.position.set(fx, 0.39, fz);
      const blossom = new THREE.Mesh(new THREE.SphereGeometry(0.065, 8, 8), mat(colors[i % colors.length], 0.6));
      blossom.position.set(fx, 0.52, fz);
      g.add(stem, blossom);
    }
    return g;
  },

  sidewalk(p) {
    const g = new THREE.Group();
    const slab = box(14, 0.12, 2.8, mat(p.color ?? '#b8bdc4', 0.92));
    slab.position.y = 0.06;
    const curb = box(14, 0.14, 0.18, mat('#9aa1aa', 0.9));
    curb.position.set(0, 0.07, 1.4);
    g.add(slab, curb);
    return g;
  },

  road(p) {
    const g = new THREE.Group();
    const asphalt = box(18, 0.04, 4.4, mat(p.color ?? '#2f343c', 0.95));
    asphalt.position.y = 0.02;
    g.add(asphalt);
    const dashMat = mat('#eab308', 0.7);
    for (let x = -7; x <= 7; x += 2.2) {
      const dash = box(1.1, 0.01, 0.12, dashMat);
      dash.position.set(x, 0.045, 0);
      g.add(dash);
    }
    return g;
  },

  park_bench(p) {
    const g = new THREE.Group();
    const wood = mat(p.color ?? '#8b5a2b', 0.85);
    const iron = mat('#22262e', 0.45, 0.7);
    const seat = box(1.5, 0.06, 0.45, wood);
    seat.position.y = 0.45;
    const back = box(1.5, 0.36, 0.05, wood);
    back.position.set(0, 0.72, -0.2);
    back.rotation.x = -0.15;
    const legL = box(0.08, 0.45, 0.42, iron);
    legL.position.set(-0.62, 0.225, 0);
    const legR = legL.clone();
    legR.position.x = 0.62;
    g.add(seat, back, legL, legR);
    return g;
  },

  fire_hydrant(p) {
    const g = new THREE.Group();
    const red = mat(p.color ?? '#dc2626', 0.45, 0.25);
    const body = cyl(0.11, 0.13, 0.62, red, 12);
    body.position.y = 0.31;
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 8), red);
    cap.position.y = 0.62;
    const nozzle = cyl(0.045, 0.045, 0.32, mat('#cbd5e1', 0.35, 0.7), 10);
    nozzle.rotation.z = Math.PI / 2;
    nozzle.position.y = 0.46;
    g.add(body, cap, nozzle);
    return g;
  },

  building_facade(p) {
    const g = new THREE.Group();
    const wall = box(7.5, 5.2, 0.4, mat(p.color ?? '#a46049', 0.9));
    wall.position.y = 2.6;
    const door = box(1.1, 2.2, 0.1, mat('#3b2f2f', 0.7));
    door.position.set(0, 1.1, 0.2);
    const awning = box(3.4, 0.12, 0.85, mat('#1d4ed8', 0.75));
    awning.position.set(0, 2.45, 0.52);
    awning.rotation.x = 0.22;
    const glass = new THREE.MeshStandardMaterial({ color: '#93c5fd', roughness: 0.15, metalness: 0.25 });
    for (const wx of [-2.2, 2.2]) {
      const w1 = box(1.4, 1.3, 0.08, glass);
      w1.position.set(wx, 1.5, 0.2);
      const w2 = box(1.2, 1.1, 0.08, glass);
      w2.position.set(wx, 3.6, 0.2);
      g.add(w1, w2);
    }
    const wTop = box(1.2, 1.1, 0.08, glass);
    wTop.position.set(0, 3.6, 0.2);
    g.add(wall, door, awning, wTop);
    return g;
  },

  traffic_cone() {
    const g = new THREE.Group();
    const base = box(0.32, 0.04, 0.32, mat('#f97316', 0.7));
    base.position.y = 0.02;
    const cone = cyl(0.03, 0.13, 0.56, mat('#f97316', 0.65), 14);
    cone.position.y = 0.3;
    const band = cyl(0.068, 0.09, 0.11, new THREE.MeshStandardMaterial({
      color: '#ffffff', emissive: '#e2e8f0', emissiveIntensity: 0.25, roughness: 0.3,
    }), 14);
    band.position.y = 0.36;
    g.add(base, cone, band);
    return g;
  },

  barricade() {
    const g = new THREE.Group();
    const board = box(1.4, 0.28, 0.06, mat('#f97316', 0.75));
    board.position.y = 0.82;
    const stripe1 = box(0.24, 0.29, 0.07, mat('#ffffff', 0.6));
    stripe1.position.set(-0.35, 0.82, 0);
    const stripe2 = stripe1.clone();
    stripe2.position.x = 0.35;
    const legMat = mat('#334155', 0.5, 0.6);
    for (const lx of [-0.58, 0.58]) {
      const l1 = box(0.06, 0.96, 0.06, legMat);
      l1.position.set(lx, 0.46, 0.14);
      l1.rotation.x = -0.22;
      const l2 = box(0.06, 0.96, 0.06, legMat);
      l2.position.set(lx, 0.46, -0.14);
      l2.rotation.x = 0.22;
      g.add(l1, l2);
    }
    g.add(board, stripe1, stripe2);
    return g;
  },

  sign_post(p) {
    const g = new THREE.Group();
    const pole = cyl(0.03, 0.035, 2.3, mat('#64748b', 0.4, 0.7), 10);
    pole.position.y = 1.15;
    const sign = box(0.58, 0.46, 0.04, mat(p.color ?? '#facc15', 0.45));
    sign.position.set(0, 2.15, 0.03);
    g.add(pole, sign);
    return g;
  },

  trash_can() {
    const g = new THREE.Group();
    const body = cyl(0.24, 0.2, 0.78, mat('#475569', 0.55, 0.5), 14);
    body.position.y = 0.39;
    const lid = cyl(0.26, 0.26, 0.08, mat('#334155', 0.5, 0.5), 14);
    lid.position.y = 0.8;
    g.add(body, lid);
    return g;
  },

  // ---- Vehicles ----
  car(p) {
    const g = new THREE.Group();
    const paint = mat(p.color ?? '#2563eb', 0.32, 0.35);
    const glass = mat('#1e293b', 0.15, 0.5);
    const tire = mat('#111827', 0.9);
    const rim = mat('#cbd5e1', 0.3, 0.8);
    const body = box(3.6, 0.62, 1.55, paint);
    body.position.y = 0.58;
    const cabin = box(1.9, 0.54, 1.42, paint);
    cabin.position.set(-0.15, 1.12, 0);
    const windshield = box(1.96, 0.42, 1.32, glass);
    windshield.position.set(-0.15, 1.12, 0);
    const hlMat = new THREE.MeshStandardMaterial({ color: '#fef9c3', emissive: '#fef08a', emissiveIntensity: 0.9 });
    const tlMat = new THREE.MeshStandardMaterial({ color: '#ef4444', emissive: '#dc2626', emissiveIntensity: 0.8 });
    const hl = box(0.06, 0.16, 1.25, hlMat);
    hl.position.set(1.8, 0.62, 0);
    const tl = box(0.06, 0.16, 1.25, tlMat);
    tl.position.set(-1.8, 0.62, 0);
    g.add(body, cabin, windshield, hl, tl);
    for (const [wx, wz] of [[-1.08, 0.78], [1.08, 0.78], [-1.08, -0.78], [1.08, -0.78]]) {
      const w = cyl(0.32, 0.32, 0.22, tire, 16);
      w.rotation.x = Math.PI / 2;
      w.position.set(wx, 0.32, wz);
      const hub = cyl(0.16, 0.16, 0.24, rim, 12);
      hub.rotation.x = Math.PI / 2;
      hub.position.set(wx, 0.32, wz);
      g.add(w, hub);
    }
    return g;
  },

  police_car() {
    const g = propBuilders.car({ type: 'car', pos: [0, 0, 0], color: '#111827' });
    const doors = box(1.5, 0.64, 1.57, mat('#f8fafc', 0.35, 0.2));
    doors.position.set(-0.05, 0.58, 0);
    const barRed = box(0.18, 0.12, 0.45, new THREE.MeshStandardMaterial({ color: '#ef4444', emissive: '#ef4444', emissiveIntensity: 1.6 }));
    barRed.position.set(-0.15, 1.45, -0.24);
    const barBlue = box(0.18, 0.12, 0.45, new THREE.MeshStandardMaterial({ color: '#3b82f6', emissive: '#3b82f6', emissiveIntensity: 1.6 }));
    barBlue.position.set(-0.15, 1.45, 0.24);
    g.add(doors, barRed, barBlue);
    return g;
  },

  fire_truck() {
    const g = new THREE.Group();
    const red = mat('#dc2626', 0.32, 0.28);
    const chrome = mat('#d1d5db', 0.25, 0.85);
    const tire = mat('#111827', 0.9);
    const body = box(5.4, 1.6, 1.9, red);
    body.position.set(-0.4, 1.22, 0);
    const cab = box(1.6, 1.75, 1.9, red);
    cab.position.set(2.3, 1.3, 0);
    const glass = box(0.12, 0.72, 1.65, mat('#1e293b', 0.15, 0.5));
    glass.position.set(3.08, 1.58, 0);
    const bumper = box(0.24, 0.32, 2.0, chrome);
    bumper.position.set(3.16, 0.55, 0);
    const ladder = box(4.6, 0.16, 0.55, chrome);
    ladder.position.set(-0.4, 2.15, 0);
    const siren = box(0.22, 0.16, 1.1, new THREE.MeshStandardMaterial({ color: '#ef4444', emissive: '#ff2222', emissiveIntensity: 1.5 }));
    siren.position.set(2.3, 2.25, 0);
    g.add(body, cab, glass, bumper, ladder, siren);
    for (const [wx, wz] of [[-2.0, 0.96], [1.9, 0.96], [-2.0, -0.96], [1.9, -0.96]]) {
      const w = cyl(0.42, 0.42, 0.28, tire, 16);
      w.rotation.x = Math.PI / 2;
      w.position.set(wx, 0.42, wz);
      g.add(w);
    }
    return g;
  },

  truck(p) {
    const g = new THREE.Group();
    const paint = mat(p.color ?? '#eab308', 0.4, 0.25);
    const tire = mat('#111827', 0.9);
    const bed = box(2.3, 0.65, 1.65, paint);
    bed.position.set(-0.85, 0.68, 0);
    const cab = box(1.65, 1.22, 1.65, paint);
    cab.position.set(1.0, 0.98, 0);
    const glass = box(1.7, 0.48, 1.52, mat('#1e293b', 0.15, 0.5));
    glass.position.set(1.0, 1.24, 0);
    g.add(bed, cab, glass);
    for (const [wx, wz] of [[-1.2, 0.84], [1.1, 0.84], [-1.2, -0.84], [1.1, -0.84]]) {
      const w = cyl(0.36, 0.36, 0.24, tire, 16);
      w.rotation.x = Math.PI / 2;
      w.position.set(wx, 0.36, wz);
      g.add(w);
    }
    return g;
  },
};

// ---------------------------------------------------------------------------
// Set assembly
// ---------------------------------------------------------------------------
export interface BuiltSet {
  group: THREE.Group;
  def: SetDef;
  dispose(): void;
}

export function buildSet(def: SetDef): BuiltSet {
  const group = new THREE.Group();
  group.name = `set:${def.id}`;
  const disposables: Array<THREE.BufferGeometry | THREE.Material> = [];

  // Floor
  const floorColor = def.floor?.color ?? '#808080';
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(32, 32),
    mat(floorColor, def.floor?.roughness ?? 0.9, def.floor?.metalness ?? 0.0)
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  group.add(floor);
  disposables.push(floor.geometry, floor.material as THREE.Material);

  // Walls
  const wallH = def.wallHeight ?? 8;
  const wallM = def.wallMetalness ?? 0.0;
  const wallR = wallM > 0.2 ? 0.38 : 0.95;
  const wallMat = (color: string) => mat(color, wallR, wallM);
  if (def.walls?.back) {
    const w = new THREE.Mesh(new THREE.PlaneGeometry(24, wallH), wallMat(def.walls.back.color));
    w.position.set(0, wallH / 2, def.walls.back.z ?? -3.5);
    w.receiveShadow = true;
    group.add(w);
    disposables.push(w.geometry, w.material as THREE.Material);
  }
  if (def.walls?.left) {
    const w = new THREE.Mesh(new THREE.PlaneGeometry(24, wallH), wallMat(def.walls.left.color));
    w.position.set(def.walls.left.x ?? -4.5, wallH / 2, 0);
    w.rotation.y = Math.PI / 2;
    w.receiveShadow = true;
    group.add(w);
    disposables.push(w.geometry, w.material as THREE.Material);
  }
  if (def.walls?.right) {
    const w = new THREE.Mesh(new THREE.PlaneGeometry(24, wallH), wallMat(def.walls.right.color));
    w.position.set(def.walls.right.x ?? 4.5, wallH / 2, 0);
    w.rotation.y = -Math.PI / 2;
    w.receiveShadow = true;
    group.add(w);
    disposables.push(w.geometry, w.material as THREE.Material);
  }

  // Optional ceiling (e.g. elevator cab)
  if (def.ceiling) {
    const c = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      mat(def.ceiling.color, def.ceiling.roughness ?? 0.8, def.ceiling.metalness ?? 0.1)
    );
    c.rotation.x = Math.PI / 2;
    c.position.y = def.ceiling.y ?? 2.6;
    group.add(c);
    disposables.push(c.geometry, c.material as THREE.Material);
  }

  // Props
  for (const prop of def.props ?? []) {
    const builder = propBuilders[prop.type];
    if (!builder) {
      console.warn(`[sets] unknown prop type: ${prop.type}`);
      continue;
    }
    const obj = builder(prop);
    obj.position.set(...prop.pos);
    if (prop.rot) obj.rotation.set(...prop.rot);
    if (prop.scale) obj.scale.set(...prop.scale);
    group.add(obj);
    obj.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.isMesh) {
        disposables.push(mesh.geometry);
        const m = mesh.material;
        if (Array.isArray(m)) disposables.push(...m);
        else if (m) disposables.push(m);
      }
    });
  }

  return {
    group,
    def,
    dispose() {
      for (const d of disposables) d.dispose();
      group.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Lighting presets
// ---------------------------------------------------------------------------
export interface LightingRig {
  group: THREE.Group;
  setPreset(name: LightingPresetName): void;
  dispose(): void;
}

interface PresetConfig {
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  ambient: string;
  ambientIntensity: number;
  key: { color: string; intensity: number; pos: [number, number, number] };
  fill: { color: string; intensity: number; pos: [number, number, number] } | null;
  rim: { color: string; intensity: number; pos: [number, number, number] } | null;
  background: string;
}

const PRESETS: Record<LightingPresetName, PresetConfig> = {
  sitcom: {
    hemiSky: '#ffffff', hemiGround: '#b0a89a', hemiIntensity: 0.9,
    ambient: '#ffffff', ambientIntensity: 0.5,
    key: { color: '#fff6e8', intensity: 2.2, pos: [2.5, 4, 3] },
    fill: { color: '#dce8ff', intensity: 0.9, pos: [-3, 2, 2.5] },
    rim: { color: '#cfe0ff', intensity: 0.7, pos: [0, 3, -3] },
    background: '#2a2d34',
  },
  moody: {
    hemiSky: '#3a4a6a', hemiGround: '#1a1410', hemiIntensity: 0.35,
    ambient: '#2a3040', ambientIntensity: 0.25,
    key: { color: '#ffb87a', intensity: 1.8, pos: [-2.5, 3, 2] },
    fill: { color: '#4a5a8a', intensity: 0.4, pos: [3, 1.5, 1] },
    rim: { color: '#7a9aff', intensity: 1.6, pos: [0.5, 2.5, -3] },
    background: '#14161c',
  },
  sunny: {
    hemiSky: '#bfe3ff', hemiGround: '#c8b89a', hemiIntensity: 1.1,
    ambient: '#ffffff', ambientIntensity: 0.55,
    key: { color: '#fff2d0', intensity: 2.8, pos: [3, 5, 2.5] },
    fill: { color: '#cfe4ff', intensity: 0.7, pos: [-2.5, 2, 2] },
    rim: null,
    background: '#3a4a5a',
  },
  night: {
    hemiSky: '#1a2438', hemiGround: '#0a0c10', hemiIntensity: 0.3,
    ambient: '#141a26', ambientIntensity: 0.3,
    key: { color: '#8aa8d8', intensity: 0.9, pos: [2, 4, 2] },
    fill: { color: '#2a3a5a', intensity: 0.3, pos: [-3, 1.5, 1] },
    rim: { color: '#4a6a9a', intensity: 0.8, pos: [0, 2.5, -3] },
    background: '#0a0c12',
  },
  neon: {
    hemiSky: '#2a1a3a', hemiGround: '#0a0a14', hemiIntensity: 0.3,
    ambient: '#1a1030', ambientIntensity: 0.3,
    key: { color: '#ff4fa0', intensity: 1.6, pos: [-3, 3, 2] },
    fill: { color: '#28d8e8', intensity: 1.4, pos: [3, 2, 1.5] },
    rim: { color: '#a04fff', intensity: 1.2, pos: [0, 3, -3] },
    background: '#0c0a14',
  },
};

export function createLightingRig(): LightingRig {
  const group = new THREE.Group();
  group.name = 'lighting';

  const hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 1);
  const ambient = new THREE.AmbientLight(0xffffff, 0.5);
  const key = new THREE.DirectionalLight(0xffffff, 2);
  const fill = new THREE.DirectionalLight(0xffffff, 0.5);
  const rim = new THREE.DirectionalLight(0xffffff, 0.5);

  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -6;
  key.shadow.camera.right = 6;
  key.shadow.camera.top = 6;
  key.shadow.camera.bottom = -6;
  key.shadow.camera.near = 0.5;
  key.shadow.camera.far = 20;
  key.shadow.bias = -0.0005;
  key.shadow.radius = 4; // soft shadows (PCFSoftShadowMap)

  fill.castShadow = false;
  rim.castShadow = false;

  group.add(hemi, ambient, key, fill, rim);
  // Point the shadow-casting key light at the stage center.
  key.target.position.set(0, 1, 0);
  group.add(key.target);

  let current: LightingPresetName = 'sitcom';

  function setPreset(name: LightingPresetName): void {
    current = name;
    const p = PRESETS[name];
    hemi.color.set(p.hemiSky);
    hemi.groundColor.set(p.hemiGround);
    hemi.intensity = p.hemiIntensity;
    ambient.color.set(p.ambient);
    ambient.intensity = p.ambientIntensity;
    key.color.set(p.key.color);
    key.intensity = p.key.intensity;
    key.position.set(...p.key.pos);
    if (p.fill) {
      fill.visible = true;
      fill.color.set(p.fill.color);
      fill.intensity = p.fill.intensity;
      fill.position.set(...p.fill.pos);
    } else {
      fill.visible = false;
    }
    if (p.rim) {
      rim.visible = true;
      rim.color.set(p.rim.color);
      rim.intensity = p.rim.intensity;
      rim.position.set(...p.rim.pos);
    } else {
      rim.visible = false;
    }
  }

  setPreset('sitcom');

  return {
    group,
    setPreset,
    dispose() {
      group.clear();
    },
  };
}

export function getPresetBackground(name: LightingPresetName): string {
  return PRESETS[name].background;
}