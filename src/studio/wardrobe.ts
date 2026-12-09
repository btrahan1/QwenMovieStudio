/**
 * 3D Costume & Wardrobe System.
 *
 * Modular, bone-attached costumes built from Three.js primitives with clean
 * stylized materials. Everything is parented directly to the VRM's normalized
 * humanoid bones (head / chest / hips / rightHand), so hats & helmets ride the
 * head bone and vests & badges ride the torso — they follow every nod, sway
 * and gesture for free.
 *
 * Head placement is calibrated per character from the actual head mesh bounds
 * (falling back to a calibrated ~+0.13m offset above the head bone), so hats
 * sit squarely on top of the head and glasses sit over the eyes on both VRM
 * 0.x and 1.0 characters.
 */
import * as THREE from 'three';
import type { LoadedCharacter } from './character';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------
export type CostumeId =
  | 'none'
  | 'firefighter'
  | 'police'
  | 'construction'
  | 'office'
  | 'doctor'
  | 'chef'
  | 'detective'
  | 'santa';

export const COSTUME_IDS: CostumeId[] = [
  'none', 'firefighter', 'police', 'construction',
  'office', 'doctor', 'chef', 'detective', 'santa',
];

export const COSTUME_LABELS: Record<CostumeId, string> = {
  none: 'Default outfit',
  firefighter: 'Firefighter',
  police: 'Police officer',
  construction: 'Construction worker',
  office: 'Office',
  doctor: 'Doctor',
  chef: 'Chef',
  detective: 'Detective',
  santa: 'Santa',
};

/** Outfit tint swatches shown in the Cast panel ('none' = leave clothing alone). */
export const TINT_SWATCHES: Array<{ value: string; label: string; css: string }> = [
  { value: 'none', label: 'No tint', css: '#8a8f9c' },
  { value: '#3b6ea5', label: 'Blue', css: '#3b6ea5' },
  { value: '#a53b4b', label: 'Red', css: '#a53b4b' },
  { value: '#3ba56a', label: 'Green', css: '#3ba56a' },
  { value: '#c2a03b', label: 'Gold', css: '#c2a03b' },
  { value: '#7c5bff', label: 'Purple', css: '#7c5bff' },
  { value: '#2e3240', label: 'Charcoal', css: '#2e3240' },
];

export interface Wardrobe {
  /** Swap the costume preset live. */
  setCostume(id: CostumeId): void;
  /** Tint clothing meshes ('none'/null removes the tint). */
  setTint(hex: string | null): void;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Materials (clean stylized look)
// ---------------------------------------------------------------------------
function stylized(color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.65,
    metalness: 0.05,
    ...opts,
  });
}

const MAT = {
  fireRed: () => stylized(0xc22b20, { roughness: 0.5 }),
  fireDark: () => stylized(0x23262e, { roughness: 0.8 }),
  neonYellow: () => stylized(0xe8ff3a, { roughness: 0.35, emissive: 0x556b00, emissiveIntensity: 0.35 }),
  gold: () => stylized(0xd9a520, { roughness: 0.3, metalness: 0.75 }),
  silver: () => stylized(0xc8ccd4, { roughness: 0.25, metalness: 0.85 }),
  navy: () => stylized(0x1f2a4a, { roughness: 0.6 }),
  navyDark: () => stylized(0x161e36, { roughness: 0.6 }),
  hardHatYellow: () => stylized(0xffc400, { roughness: 0.35 }),
  hiVisOrange: () => stylized(0xff7a1a, { roughness: 0.55 }),
  hiVisYellow: () => stylized(0xd8f542, { roughness: 0.5 }),
  reflective: () => stylized(0xdfe4ea, { roughness: 0.2, metalness: 0.6 }),
  white: () => stylized(0xf4f4f0, { roughness: 0.7 }),
  tieBlue: () => stylized(0x2b4a8c, { roughness: 0.55 }),
  badgeWhite: () => stylized(0xfafafa, { roughness: 0.4 }),
  frameDark: () => stylized(0x1c1e24, { roughness: 0.4, metalness: 0.3 }),
  lensDark: () => stylized(0x0c0e14, { roughness: 0.15, metalness: 0.4 }),
  lensTint: () => stylized(0x2a2418, { roughness: 0.15, metalness: 0.4 }),
  skinTone: () => stylized(0xb0b6c2, { roughness: 0.8 }), // stethoscope tubing uses dark rubber instead
  rubber: () => stylized(0x2a2d34, { roughness: 0.9 }),
  fedora: () => stylized(0x4a3b2e, { roughness: 0.75 }),
  fedoraBand: () => stylized(0x2b211a, { roughness: 0.7 }),
  santaRed: () => stylized(0xc42a2a, { roughness: 0.7 }),
  fur: () => stylized(0xf2f0ea, { roughness: 0.95 }),
  scrubs: () => stylized(0x3f7fae, { roughness: 0.7 }),
};

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------
function mesh(geo: THREE.BufferGeometry, mat: THREE.Material): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = true;
  return m;
}

/** A thin horizontal band (reflective stripe). */
function band(radius: number, height: number, mat: THREE.Material, y: number, z = 0): THREE.Mesh {
  const m = mesh(new THREE.CylinderGeometry(radius, radius, height, 24, 1, true), mat);
  m.position.set(0, y, z);
  return m;
}

/** Rounded box-ish slab (badges, shields) via a scaled sphere. */
function slab(w: number, h: number, d: number, mat: THREE.Material): THREE.Mesh {
  const m = mesh(new THREE.SphereGeometry(0.5, 16, 12), mat);
  m.scale.set(w, h, d);
  return m;
}

// ---------------------------------------------------------------------------
// Head calibration
// ---------------------------------------------------------------------------
interface HeadCalibration {
  /** Y of the top of the head in head-bone local space. */
  top: number;
  /** Y of the eyes in head-bone local space. */
  eyeY: number;
  /** Approximate head radius in head-bone local space. */
  radius: number;
}

const HEAD_NAME_RE = /head|face|ear|nose|eye|jaw|cheek|forehead|hair|neck/i;

/**
 * Compute where the top of the head and the eyes are in head-bone local space
 * by measuring the character's actual head meshes. Falls back to calibrated
 * offsets (~+0.13m above the head bone) when no meshes can be found.
 */
function calibrateHead(character: LoadedCharacter, headBone: THREE.Object3D): HeadCalibration {
  const fallback: HeadCalibration = { top: 0.13, eyeY: 0.02, radius: 0.095 };
  try {
    character.vrm.scene.updateMatrixWorld(true);
    const headInv = new THREE.Matrix4().copy(headBone.matrixWorld).invert();

    const box = new THREE.Box3();
    const tmp = new THREE.Box3();
    let found = false;

    character.vrm.scene.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!(m as THREE.Mesh).isMesh) return;
      const name = `${m.name} ${m.parent?.name ?? ''}`;
      if (!HEAD_NAME_RE.test(name)) return;
      // Skip pure hair/eye meshes for the top-of-head measurement is overkill;
      // hair sits on the head anyway, so include everything head-ish.
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      if (!m.geometry.boundingBox) return;
      tmp.copy(m.geometry.boundingBox).applyMatrix4(
        new THREE.Matrix4().multiplyMatrices(headInv, m.matrixWorld)
      );
      box.union(tmp);
      found = true;
    });

    if (!found || box.isEmpty()) return fallback;

    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const top = box.max.y;
    const radius = Math.max(0.05, Math.min(size.x, size.z) * 0.5);
    // Eyes sit roughly 40% down from the top of the head box.
    const eyeY = top - size.y * 0.4;
    void center;
    return { top, eyeY, radius };
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Costume builders — each returns a group parented to a bone
// ---------------------------------------------------------------------------
type Bone = THREE.Object3D | null;

interface BuildCtx {
  head: Bone;
  chest: Bone;
  hips: Bone;
  rightHand: Bone;
  cal: HeadCalibration;
}

function glasses(ctx: BuildCtx, opts: { aviator?: boolean; tint?: number } = {}): THREE.Group {
  const g = new THREE.Group();
  const frame = opts.aviator ? MAT.gold() : MAT.frameDark();
  const lensMat = opts.tint !== undefined
    ? stylized(opts.tint, { roughness: 0.15, metalness: 0.4, transparent: true, opacity: 0.85 })
    : MAT.lensDark();
  const r = ctx.cal.radius;
  const lensR = opts.aviator ? r * 0.42 : r * 0.34;

  for (const side of [-1, 1]) {
    const lens = mesh(new THREE.CylinderGeometry(lensR, lensR, 0.004, 20), lensMat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(side * r * 0.42, 0, r * 0.92);
    g.add(lens);

    const rim = mesh(new THREE.TorusGeometry(lensR, 0.0035, 8, 24), frame);
    rim.position.copy(lens.position);
    g.add(rim);

    // Temple arm back to the ear.
    const arm = mesh(new THREE.BoxGeometry(0.004, 0.004, r * 0.95), frame);
    arm.position.set(side * (r * 0.42 + lensR * 0.9), 0.004, r * 0.45);
    g.add(arm);
  }
  // Bridge.
  const bridge = mesh(new THREE.BoxGeometry(r * 0.2, 0.004, 0.004), frame);
  bridge.position.set(0, lensR * 0.35, r * 0.92);
  g.add(bridge);

  g.position.y = ctx.cal.eyeY;
  g.userData.bone = 'head';
  return g;
}

function hatBase(ctx: BuildCtx): THREE.Group {
  const g = new THREE.Group();
  g.position.y = ctx.cal.top - 0.01; // sink slightly so hats sit on the skull
  g.userData.bone = 'head';
  return g;
}

function buildFirefighter(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Helmet on the head bone ---
  const hat = hatBase(ctx);
  const dome = mesh(new THREE.SphereGeometry(r * 1.12, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), MAT.fireRed());
  dome.position.y = -r * 0.15;
  hat.add(dome);
  // Wide brim (front & back longer, classic firefighter shape).
  const brim = mesh(new THREE.CylinderGeometry(r * 1.55, r * 1.65, 0.012, 28), MAT.fireRed());
  brim.scale.z = 1.25;
  brim.position.y = -r * 0.14;
  hat.add(brim);
  // Gold front shield.
  const shield = slab(r * 0.62, r * 0.75, r * 0.18, MAT.gold());
  shield.position.set(0, r * 0.12, r * 1.02);
  hat.add(shield);
  // Rear ridge/peak.
  const peak = mesh(new THREE.BoxGeometry(r * 0.16, r * 0.3, r * 0.9), MAT.fireRed());
  peak.position.set(0, r * 0.28, -r * 0.35);
  hat.add(peak);
  out.push(hat);

  // --- Turnout vest on the chest bone ---
  const vest = new THREE.Group();
  const torso = mesh(new THREE.CylinderGeometry(0.155, 0.17, 0.42, 20), MAT.fireDark());
  torso.position.y = -0.05;
  torso.scale.z = 0.72;
  vest.add(torso);
  // Neon-yellow reflective stripes.
  const s1 = band(0.163, 0.035, MAT.neonYellow(), 0.06);
  s1.scale.z = 0.72;
  vest.add(s1);
  const s2 = band(0.168, 0.035, MAT.neonYellow(), -0.1);
  s2.scale.z = 0.72;
  vest.add(s2);
  const s3 = band(0.172, 0.035, MAT.neonYellow(), -0.24);
  s3.scale.z = 0.72;
  vest.add(s3);
  out.push(vest);
  return out;
}

function buildPolice(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Peaked cap on the head bone ---
  const hat = hatBase(ctx);
  const crown = mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.12, r * 0.55, 24), MAT.navy());
  crown.position.y = r * 0.12;
  hat.add(crown);
  const topDisc = mesh(new THREE.CylinderGeometry(r * 1.18, r * 1.05, 0.02, 24), MAT.navyDark());
  topDisc.position.y = r * 0.42;
  hat.add(topDisc);
  // Peak (visor) at the front.
  const visor = mesh(new THREE.CylinderGeometry(r * 1.05, r * 1.05, 0.012, 24, 1, false, -Math.PI * 0.42, Math.PI * 0.84), MAT.frameDark());
  visor.position.set(0, -r * 0.12, r * 0.28);
  visor.rotation.x = 0.18;
  hat.add(visor);
  // Gold badge on the cap front.
  const capBadge = slab(r * 0.3, r * 0.34, r * 0.1, MAT.gold());
  capBadge.position.set(0, r * 0.14, r * 1.02);
  hat.add(capBadge);
  out.push(hat);

  // --- Aviator sunglasses over the eyes (head bone) ---
  out.push(glasses(ctx, { aviator: true, tint: 0x3a3020 }));

  // --- Chest: gold badge + radio clip ---
  const chest = new THREE.Group();
  const shirt = mesh(new THREE.CylinderGeometry(0.15, 0.165, 0.4, 20), MAT.navy());
  shirt.position.y = -0.05;
  shirt.scale.z = 0.72;
  chest.add(shirt);
  const badge = slab(0.055, 0.07, 0.018, MAT.gold());
  badge.position.set(-0.07, 0.06, 0.115);
  chest.add(badge);
  const radio = mesh(new THREE.BoxGeometry(0.03, 0.06, 0.02), MAT.frameDark());
  radio.position.set(0.075, 0.08, 0.11);
  chest.add(radio);
  const radioAntenna = mesh(new THREE.CylinderGeometry(0.003, 0.003, 0.06, 8), MAT.frameDark());
  radioAntenna.position.set(0.075, 0.14, 0.11);
  chest.add(radioAntenna);
  out.push(chest);
  return out;
}

function buildConstruction(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Hard hat with brim & ridge ---
  const hat = hatBase(ctx);
  const dome = mesh(new THREE.SphereGeometry(r * 1.1, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), MAT.hardHatYellow());
  dome.position.y = -r * 0.1;
  hat.add(dome);
  const brim = mesh(new THREE.CylinderGeometry(r * 1.45, r * 1.5, 0.012, 28), MAT.hardHatYellow());
  brim.scale.z = 1.15;
  brim.position.y = -r * 0.1;
  hat.add(brim);
  // Ridge along the top.
  const ridge = mesh(new THREE.BoxGeometry(r * 0.14, r * 0.16, r * 1.7), MAT.hardHatYellow());
  ridge.position.y = r * 0.32;
  hat.add(ridge);
  out.push(hat);

  // --- Hi-vis safety vest with silver reflective bands ---
  const vest = new THREE.Group();
  const torso = mesh(new THREE.CylinderGeometry(0.155, 0.17, 0.42, 20), MAT.hiVisOrange());
  torso.position.y = -0.05;
  torso.scale.z = 0.72;
  vest.add(torso);
  const panel = mesh(new THREE.CylinderGeometry(0.158, 0.172, 0.4, 20, 1, true, -Math.PI * 0.35, Math.PI * 0.7), MAT.hiVisYellow());
  panel.position.y = -0.05;
  panel.scale.z = 0.73;
  vest.add(panel);
  const b1 = band(0.166, 0.03, MAT.reflective(), 0.02);
  b1.scale.z = 0.73;
  vest.add(b1);
  const b2 = band(0.171, 0.03, MAT.reflective(), -0.16);
  b2.scale.z = 0.73;
  vest.add(b2);
  out.push(vest);
  return out;
}

function buildOffice(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];

  // --- Stylish eyeglasses (head bone) ---
  out.push(glasses(ctx));

  // --- Necktie + name badge (chest bone, sits cleanly over the character's real clothes) ---
  const chest = new THREE.Group();
  // Knot + tie blade.
  const knot = mesh(new THREE.BoxGeometry(0.028, 0.024, 0.014), MAT.tieBlue());
  knot.position.set(0, 0.13, 0.115);
  chest.add(knot);
  const blade = mesh(new THREE.CylinderGeometry(0.001, 0.026, 0.24, 4), MAT.tieBlue());
  blade.rotation.y = Math.PI / 4;
  blade.position.set(0, 0.0, 0.118);
  chest.add(blade);
  // Name badge.
  const badge = mesh(new THREE.BoxGeometry(0.055, 0.028, 0.006), MAT.badgeWhite());
  badge.position.set(0.07, 0.05, 0.115);
  chest.add(badge);
  const badgeStripe = mesh(new THREE.BoxGeometry(0.055, 0.008, 0.007), MAT.tieBlue());
  badgeStripe.position.set(0.07, 0.062, 0.115);
  chest.add(badgeStripe);
  out.push(chest);
  return out;
}

function buildDoctor(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];

  // --- Glasses (head bone) ---
  out.push(glasses(ctx));

  // --- Stethoscope + medical ID badge (chest bone) ---
  const chest = new THREE.Group();
  const coat = mesh(new THREE.CylinderGeometry(0.152, 0.168, 0.42, 20), MAT.white());
  coat.position.y = -0.05;
  coat.scale.z = 0.72;
  chest.add(coat);
  // Draped tubing: torus around the collar, open at the front.
  const tube = mesh(new THREE.TorusGeometry(0.085, 0.008, 10, 28, Math.PI * 1.55), MAT.rubber());
  tube.rotation.x = Math.PI / 2 - 0.35;
  tube.rotation.z = Math.PI * 0.72;
  tube.position.set(0, 0.14, 0.03);
  chest.add(tube);
  // Hanging drop tube + chest piece.
  const drop = mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.16, 8), MAT.rubber());
  drop.position.set(0.06, 0.02, 0.1);
  chest.add(drop);
  const disc = mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.008, 16), MAT.silver());
  disc.rotation.x = Math.PI / 2;
  disc.position.set(0.06, -0.07, 0.105);
  chest.add(disc);
  // Medical ID badge.
  const badge = mesh(new THREE.BoxGeometry(0.05, 0.032, 0.006), MAT.badgeWhite());
  badge.position.set(-0.07, 0.04, 0.115);
  chest.add(badge);
  const cross1 = mesh(new THREE.BoxGeometry(0.02, 0.006, 0.007), stylized(0xd23b3b));
  cross1.position.set(-0.07, 0.04, 0.117);
  chest.add(cross1);
  const cross2 = mesh(new THREE.BoxGeometry(0.006, 0.02, 0.007), stylized(0xd23b3b));
  cross2.position.set(-0.07, 0.04, 0.117);
  chest.add(cross2);
  out.push(chest);
  return out;
}

function buildChef(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Tall pleated toque (head bone) ---
  const hat = hatBase(ctx);
  const bandMesh = mesh(new THREE.CylinderGeometry(r * 1.02, r * 0.98, r * 0.35, 24), MAT.white());
  bandMesh.position.y = r * 0.1;
  hat.add(bandMesh);
  const puff = mesh(new THREE.SphereGeometry(r * 1.25, 20, 14), MAT.white());
  puff.scale.y = 1.25;
  puff.position.y = r * 0.75;
  hat.add(puff);
  // Pleats: vertical ridges around the band.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const pleat = mesh(new THREE.BoxGeometry(0.008, r * 0.32, 0.008), MAT.white());
    pleat.position.set(Math.sin(a) * r * 1.0, r * 0.1, Math.cos(a) * r * 1.0);
    hat.add(pleat);
  }
  out.push(hat);

  // --- White neckerchief (chest bone) ---
  const chest = new THREE.Group();
  const jacket = mesh(new THREE.CylinderGeometry(0.152, 0.168, 0.42, 20), MAT.white());
  jacket.position.y = -0.05;
  jacket.scale.z = 0.72;
  chest.add(jacket);
  const kerchief = mesh(new THREE.ConeGeometry(0.055, 0.09, 4), MAT.white());
  kerchief.rotation.x = Math.PI;
  kerchief.rotation.y = Math.PI / 4;
  kerchief.position.set(0, 0.1, 0.11);
  chest.add(kerchief);
  const collar = mesh(new THREE.TorusGeometry(0.075, 0.016, 10, 24), MAT.white());
  collar.rotation.x = Math.PI / 2;
  collar.position.y = 0.14;
  chest.add(collar);
  out.push(chest);
  return out;
}

function buildDetective(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Fedora (head bone) ---
  const hat = hatBase(ctx);
  const crown = mesh(new THREE.CylinderGeometry(r * 0.85, r * 1.0, r * 0.62, 24), MAT.fedora());
  crown.position.y = r * 0.28;
  hat.add(crown);
  // Pinched crown top.
  const top = mesh(new THREE.SphereGeometry(r * 0.85, 20, 12), MAT.fedora());
  top.scale.y = 0.45;
  top.position.y = r * 0.6;
  hat.add(top);
  const brim = mesh(new THREE.CylinderGeometry(r * 1.5, r * 1.55, 0.01, 28), MAT.fedora());
  brim.scale.z = 1.2;
  brim.position.y = -r * 0.02;
  hat.add(brim);
  const ribbon = mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.02, r * 0.14, 24), MAT.fedoraBand());
  ribbon.position.y = r * 0.06;
  hat.add(ribbon);
  out.push(hat);

  // --- Dark sunglasses (head bone) ---
  out.push(glasses(ctx, { tint: 0x14161c }));
  return out;
}

function buildSanta(ctx: BuildCtx): THREE.Group[] {
  const out: THREE.Group[] = [];
  const r = ctx.cal.radius;

  // --- Santa hat: white fur trim + red cone + pom-pom (head bone) ---
  const hat = hatBase(ctx);
  const trim = mesh(new THREE.TorusGeometry(r * 1.05, r * 0.22, 12, 28), MAT.fur());
  trim.rotation.x = Math.PI / 2;
  trim.position.y = -r * 0.02;
  hat.add(trim);
  // Cone flopping back.
  const cone = mesh(new THREE.ConeGeometry(r * 0.95, r * 1.7, 20), MAT.santaRed());
  cone.position.set(0, r * 0.75, -r * 0.25);
  cone.rotation.x = -0.35;
  hat.add(cone);
  const pom = mesh(new THREE.SphereGeometry(r * 0.28, 14, 10), MAT.fur());
  pom.position.set(0, r * 1.28, -r * 0.72);
  hat.add(pom);
  out.push(hat);
  return out;
}

const BUILDERS: Record<Exclude<CostumeId, 'none'>, (ctx: BuildCtx) => THREE.Group[]> = {
  firefighter: buildFirefighter,
  police: buildPolice,
  construction: buildConstruction,
  office: buildOffice,
  doctor: buildDoctor,
  chef: buildChef,
  detective: buildDetective,
  santa: buildSanta,
};

// ---------------------------------------------------------------------------
// Tint support
// ---------------------------------------------------------------------------
const SKIP_TINT_NAME_RE = /skin|face|head|hair|eyebrow|eyelash|eye|teeth|tongue|ear|nose|palm|finger|toe|scalp|body|leg|arm|hand|foot/i;

function isClothingMesh(obj: THREE.Object3D): boolean {
  const m = obj as THREE.Mesh;
  if (!(m as THREE.Mesh).isMesh) return false;
  const name = `${m.name} ${m.parent?.name ?? ''}`.toLowerCase();
  return !SKIP_TINT_NAME_RE.test(name);
}

// ---------------------------------------------------------------------------
// Wardrobe
// ---------------------------------------------------------------------------
export function createWardrobe(character: LoadedCharacter): Wardrobe {
  const humanoid = character.vrm.humanoid;
  const head = humanoid.getNormalizedBoneNode('head');
  const chest = humanoid.getNormalizedBoneNode('chest');
  const hips = humanoid.getNormalizedBoneNode('hips');
  const rightHand = humanoid.getNormalizedBoneNode('rightHand');

  const cal = head ? calibrateHead(character, head) : { top: 0.13, eyeY: 0.02, radius: 0.095 };
  const ctx: BuildCtx = { head, chest, hips, rightHand, cal };

  const root = new THREE.Group();
  root.name = 'wardrobe';
  character.vrm.scene.add(root);

  let currentCostume: CostumeId = 'none';
  let currentTint: string | null = null;
  const costumeGroups: THREE.Group[] = [];

  function clearCostume(): void {
    for (const g of costumeGroups) {
      g.removeFromParent();
      g.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if ((m as THREE.Mesh).isMesh) {
          m.geometry.dispose();
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          mats.forEach((mat) => mat.dispose());
        }
      });
    }
    costumeGroups.length = 0;
  }

  function applyTint(): void {
    for (const g of costumeGroups) {
      g.traverse((obj) => {
        if (!isClothingMesh(obj)) return;
        const m = obj as THREE.Mesh;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          const std = mat as THREE.MeshStandardMaterial;
          if (std.color && currentTint) {
            // Subtle tint: blend the clothing color toward the chosen hue.
            std.color.lerp(new THREE.Color(currentTint), 0.45);
          }
        }
      });
    }
  }

  function setCostume(id: CostumeId): void {
    clearCostume();
    currentCostume = id;
    if (id === 'none') return;
    const builder = BUILDERS[id];
    if (!builder) return;
    const groups = builder(ctx);
    for (const g of groups) {
      // Head-tagged pieces ride the head bone; everything else rides the chest
      // (falling back to hips, then the scene root).
      const boneName = (g.userData.bone as string | undefined) ?? 'chest';
      let bone: THREE.Object3D | null;
      if (boneName === 'head') bone = head ?? chest ?? hips ?? character.vrm.scene;
      else bone = chest ?? hips ?? character.vrm.scene;
      // Costume pieces are authored facing +Z; VRM 0.x normalized bones face -Z (baseYaw ~= PI).
      if (Math.abs(character.baseYaw) > 1) {
        g.rotation.y += Math.PI;
      }
      bone.add(g);
      costumeGroups.push(g);
    }
    if (currentTint) applyTint();
  }

  function setTint(hex: string | null): void {
    // Rebuild so tint blending always starts from the pristine material colors.
    const prev = currentCostume;
    currentTint = hex && hex !== 'none' ? hex : null;
    setCostume(prev);
  }

  function dispose(): void {
    clearCostume();
    root.removeFromParent();
  }

  return { setCostume, setTint, dispose };
}