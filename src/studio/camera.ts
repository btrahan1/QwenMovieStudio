/**
 * Camera rigs + shot presets.
 *
 * Every shot is computed dynamically from the cast's LIVE head positions, so it
 * works with any staging. The CameraRig smoothly eases the camera toward the
 * active shot's desired position/target each frame (hard cuts are achieved by
 * snapping; crossfades/dollies by easing).
 */
import * as THREE from 'three';

export type ShotName =
  | 'wide'
  | 'two_shot'
  | 'medium'
  | 'close_up'
  | 'extreme_close_up'
  | 'over_shoulder'
  | 'dolly_in'
  | 'dolly_out'
  | 'handheld'
  | 'orbit';

export const SHOT_NAMES: ShotName[] = [
  'wide', 'two_shot', 'medium', 'close_up', 'extreme_close_up',
  'over_shoulder', 'dolly_in', 'dolly_out', 'handheld', 'orbit',
];

/** Live positions the camera rig needs. */
export interface ShotTargets {
  /** World head position per character id. */
  heads: Map<string, THREE.Vector3>;
  /** World forward unit vector per character id (direction their face points). */
  forwards?: Map<string, THREE.Vector3>;
  /** The character currently speaking (focus of most shots). */
  speaker: string | null;
  /** The other character (for two_shot / over_shoulder). */
  other: string | null;
}

interface ShotResult {
  position: THREE.Vector3;
  target: THREE.Vector3;
  fov: number;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

/**
 * Stage front direction (+Z). Sets have their back wall at -Z, so the stage
 * camera sits on the +Z side looking toward -Z.
 */
const FRONT_DIR = new THREE.Vector3(0, 0, 1);

function headOf(targets: ShotTargets, id: string | null): THREE.Vector3 | null {
  if (!id) return null;
  return targets.heads.get(id) ?? null;
}

/**
 * Best front-facing direction for a speaker portrait: uses the speaker's actual
 * facing direction blended slightly toward stage front (+Z) for a flattering
 * front / 3/4 view of both eyes and mouth (never a flat side profile).
 */
function speakerFront(targets: ShotTargets, out: THREE.Vector3): THREE.Vector3 {
  const id = targets.speaker ?? targets.other;
  const fwd = id ? targets.forwards?.get(id) : null;
  if (fwd && fwd.lengthSq() > 0.01) {
    return out.copy(fwd).multiplyScalar(0.8).addScaledVector(FRONT_DIR, 0.25).normalize();
  }
  return out.copy(FRONT_DIR);
}

/**
 * Compute the desired camera position/target/fov for a shot, given live head
 * positions. `t` is seconds since the shot started (for animated shots).
 */
export function computeShot(
  shot: ShotName,
  targets: ShotTargets,
  t: number,
  out: ShotResult
): ShotResult {
  const speakerHead = headOf(targets, targets.speaker);
  const otherHead = headOf(targets, targets.other);
  const focus = speakerHead ?? otherHead ?? _v1.set(0, 1.4, 0);

  // Center & horizontal span of all heads (so 2, 3, 4+ cast members all fit cleanly).
  const center = _v3.set(0, 0, 0);
  let minX = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  let n = 0;
  for (const h of targets.heads.values()) {
    center.add(h);
    if (h.x < minX) minX = h.x;
    if (h.x > maxX) maxX = h.x;
    if (h.z > maxZ) maxZ = h.z;
    n++;
  }
  if (n > 0) center.multiplyScalar(1 / n);
  else {
    center.set(0, 1.4, 0);
    minX = -0.8;
    maxX = 0.8;
    maxZ = 0;
  }
  const spanX = Math.max(1.2, maxX - minX);
  const frontZ = Math.max(center.z, maxZ);

  out.fov = 50;

  // Depth offset along stage front (+Z) and speaker's actual facing direction.
  const fz = FRONT_DIR.z;
  const sf = speakerFront(targets, _v2);

  switch (shot) {
    case 'wide': {
      const dist = Math.max(3.6, spanX * 2.1);
      out.position.set(center.x + 0.25, 1.85, frontZ + fz * dist);
      out.target.copy(center).add(_v1.set(0, -0.25, 0));
      out.fov = 50;
      break;
    }
    case 'two_shot': {
      // Auto-frames 2, 3, or 4+ characters cleanly from the front at head height.
      const mid = center.clone();
      const dist = Math.max(2.6, spanX * 1.65);
      out.position.set(mid.x, mid.y + 0.08, frontZ + fz * dist);
      out.target.set(mid.x, mid.y - 0.12, mid.z);
      out.fov = 44;
      break;
    }
    case 'medium': {
      // Waist-up on the speaker, facing their front / 3/4 angle.
      out.position.set(
        focus.x + sf.x * 1.75,
        focus.y + 0.05,
        focus.z + sf.z * 1.75
      );
      out.target.set(focus.x, focus.y - 0.15, focus.z);
      out.fov = 40;
      break;
    }
    case 'close_up': {
      // Face fills ~60% of the frame, looking straight at their face & mouth.
      out.position.set(
        focus.x + sf.x * 0.8,
        focus.y + 0.02,
        focus.z + sf.z * 0.8
      );
      out.target.set(focus.x, focus.y - 0.02, focus.z);
      out.fov = 34;
      break;
    }
    case 'extreme_close_up': {
      // Eyes + mouth only.
      out.position.set(
        focus.x + sf.x * 0.52,
        focus.y + 0.01,
        focus.z + sf.z * 0.52
      );
      out.target.set(focus.x, focus.y - 0.02, focus.z);
      out.fov = 30;
      break;
    }
    case 'over_shoulder': {
      // From behind the listener, over their shoulder, toward the speaker's face.
      const behind = otherHead ?? focus;
      const dir = _v1.copy(focus).sub(behind).normalize();
      out.position.set(
        behind.x - dir.x * 0.65,
        behind.y + 0.18,
        behind.z - dir.z * 0.65 + fz * 0.65
      );
      out.target.copy(focus);
      out.fov = 38;
      break;
    }
    case 'dolly_in': {
      // Slowly push in toward the speaker's face over ~4s.
      const k = Math.min(1, t / 4);
      const dist = THREE.MathUtils.lerp(2.6, 0.95, k);
      out.position.set(focus.x + sf.x * dist, focus.y + 0.04, focus.z + sf.z * dist);
      out.target.copy(focus);
      out.fov = 38;
      break;
    }
    case 'dolly_out': {
      // Slowly pull out from the speaker over ~4s.
      const k = Math.min(1, t / 4);
      const dist = THREE.MathUtils.lerp(0.95, 2.8, k);
      out.position.set(focus.x + sf.x * dist, focus.y + 0.04, focus.z + sf.z * dist);
      out.target.copy(focus);
      out.fov = 38;
      break;
    }
    case 'handheld': {
      // Medium shot with low-amplitude noise (handheld feel).
      const nx = Math.sin(t * 1.7) * 0.03 + Math.sin(t * 4.3) * 0.012;
      const ny = Math.sin(t * 2.3 + 1) * 0.025 + Math.sin(t * 5.1) * 0.01;
      out.position.set(focus.x + sf.x * 1.75 + nx, focus.y + 0.06 + ny, focus.z + sf.z * 1.75);
      out.target.set(focus.x + nx * 0.5, focus.y - 0.12 + ny * 0.5, focus.z);
      out.fov = 40;
      break;
    }
    case 'orbit': {
      // Orbit around the speaker at a fixed radius.
      const radius = 2.2;
      const angle = t * 0.5;
      out.position.set(
        focus.x + Math.sin(angle) * radius,
        focus.y + 0.3,
        focus.z + Math.cos(angle) * radius
      );
      out.target.copy(focus);
      out.fov = 45;
      break;
    }
  }

  return out;
}

/**
 * Manages the studio camera: eases toward the active shot, supports hard cuts,
 * and can hand control to OrbitControls for free-look.
 */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;

  private shot: ShotName = 'two_shot';
  private shotTime = 0;
  private result: ShotResult = {
    position: new THREE.Vector3(),
    target: new THREE.Vector3(),
    fov: 50,
  };
  private currentTarget = new THREE.Vector3(0, 1.4, 0);
  private freeOrbit = false;
  private initialized = false;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
  }

  setShot(shot: ShotName, hardCut = false): void {
    if (shot !== this.shot || hardCut) {
      this.shot = shot;
      this.shotTime = 0;
    }
    if (hardCut) this.initialized = false;
  }

  get currentShot(): ShotName {
    return this.shot;
  }

  setFreeOrbit(on: boolean): void {
    this.freeOrbit = on;
  }

  get isFreeOrbit(): boolean {
    return this.freeOrbit;
  }

  /**
   * Update the camera toward the active shot. `ease` is how quickly to approach
   * (higher = snappier). Pass a large ease (or call with hardCut) to snap.
   */
  update(dt: number, targets: ShotTargets, ease = 6): void {
    if (this.freeOrbit) return; // OrbitControls owns the camera

    this.shotTime += dt;
    computeShot(this.shot, targets, this.shotTime, this.result);

    if (!this.initialized) {
      // Snap on the first frame (or after a hard cut).
      this.camera.position.copy(this.result.position);
      this.currentTarget.copy(this.result.target);
      this.camera.fov = this.result.fov;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.currentTarget);
      this.initialized = true;
      return;
    }

    // Ease position and target.
    const k = 1 - Math.exp(-ease * dt);
    this.camera.position.lerp(this.result.position, k);
    this.currentTarget.lerp(this.result.target, k);
    this.camera.fov += (this.result.fov - this.camera.fov) * k;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(this.currentTarget);
  }

  /** Current look-at target (for OrbitControls sync). */
  getTarget(): THREE.Vector3 {
    return this.currentTarget;
  }
}