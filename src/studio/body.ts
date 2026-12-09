/**
 * Procedural body animation for VRM humanoids.
 *
 * Layered bone-rotation system that works on every VRM (0.x and 1.0) via
 * `vrm.humanoid.getNormalizedBoneNode(...)`. Layers, blended additively:
 *   - base pose: relaxed arms (never T-pose), slight knee bend
 *   - breathing: chest/spine rise and fall
 *   - weight shift: slow hip sway + counter-rotation
 *   - turn-to-target: body + head yaw toward the other speaker
 *   - gestures: idle / beat / point / shrug / hands_on_hips / wave / nod / sit
 *
 * Gestures ease in/out (~0.35s) so motion feels alive, never robotic.
 * The head bone is owned by FaceRig (sway/nods); BodyRig leaves it alone.
 */
import * as THREE from 'three';
import type { LoadedCharacter } from './character';

export type GestureName =
  | 'idle'
  | 'beat'
  | 'point'
  | 'shrug'
  | 'hands_on_hips'
  | 'wave'
  | 'nod'
  | 'sit';

export const GESTURE_NAMES: GestureName[] = [
  'idle', 'beat', 'point', 'shrug', 'hands_on_hips', 'wave', 'nod', 'sit',
];

/** Per-gesture arm/shoulder/torso targets. Rotations are radians, additive. */
interface GesturePose {
  // upper arms: [x, y, z] in VRM normalized bone space
  lUpper: [number, number, number];
  rUpper: [number, number, number];
  lForeY: number; // elbow bend forward (negative = bend forward for left arm)
  rForeY: number; // elbow bend forward (positive = bend forward for right arm)
  lHand: number;
  rHand: number;
  shoulderL: number; // shrug raises shoulders (z)
  shoulderR: number;
  spineX: number; // torso lean
  spineZ: number;
  chestX: number;
  headPitchExtra: number; // added on top of FaceRig head control (applied to neck)
  sit: number; // 0..1 sit blend
  gestureSpeed: number; // multiplier for animated oscillations
}

const BASE_POSE: GesturePose = {
  lUpper: [0.04, 0.06, 1.24],
  rUpper: [0.04, -0.06, -1.24],
  lForeY: -0.22,
  rForeY: 0.22,
  lHand: 0,
  rHand: 0,
  shoulderL: 0,
  shoulderR: 0,
  spineX: 0.02,
  spineZ: 0,
  chestX: 0,
  headPitchExtra: 0,
  sit: 0,
  gestureSpeed: 0.85,
};

const GESTURES: Record<GestureName, Partial<GesturePose>> = {
  idle: {},
  beat: {
    // Relaxed conversational hands slightly raised in front of torso
    lUpper: [0.12, 0.24, 1.08],
    rUpper: [0.12, -0.24, -1.08],
    lForeY: -0.82,
    rForeY: 0.82,
    gestureSpeed: 1.15,
  },
  point: {
    // Right arm raised forward in a natural pointing gesture
    lUpper: [0.04, 0.08, 1.22],
    rUpper: [0.05, -0.85, -0.55],
    lForeY: -0.25,
    rForeY: 0.28,
    rHand: -0.1,
    spineX: 0.04,
    gestureSpeed: 0.9,
  },
  shrug: {
    // Palms-up casual shrug with raised shoulders
    lUpper: [0.06, 0.28, 0.98],
    rUpper: [0.06, -0.28, -0.98],
    lForeY: -1.05,
    rForeY: 1.05,
    lHand: 0.25,
    rHand: -0.25,
    shoulderL: -0.14,
    shoulderR: 0.14,
    spineX: -0.02,
    gestureSpeed: 0.9,
  },
  hands_on_hips: {
    // Elbows out, forearms angled back toward waist
    lUpper: [0.02, -0.12, 0.88],
    rUpper: [0.02, 0.12, -0.88],
    lForeY: -1.25,
    rForeY: 1.25,
    lHand: 0.15,
    rHand: -0.15,
    spineZ: 0.02,
    gestureSpeed: 0.6,
  },
  wave: {
    // Friendly right-hand wave at shoulder height
    rUpper: [0.0, -0.25, -0.35],
    rForeY: 1.1,
    rHand: 0.15,
    gestureSpeed: 1.8,
  },
  nod: {
    headPitchExtra: 0.1,
    gestureSpeed: 0.85,
  },
  sit: {
    sit: 1,
    lUpper: [0.15, 0.15, 1.1],
    rUpper: [0.15, -0.15, -1.1],
    lForeY: -0.65,
    rForeY: 0.65,
    gestureSpeed: 0.7,
  },
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export class BodyRig {
  readonly character: LoadedCharacter;

  private gesture: GestureName = 'idle';
  private blend: Record<GestureName, number> = {
    idle: 1, beat: 0, point: 0, shrug: 0, hands_on_hips: 0, wave: 0, nod: 0, sit: 0,
  };

  private phase = Math.random() * 100; // animation clock
  private breathPhase = Math.random() * 100;
  private weightPhase = Math.random() * 100;

  private target: LoadedCharacter | null = null;
  private targetWorld = new THREE.Vector3();
  private turnAmount = 0; // eased 0..1 toward target
  private seated = false;

  // Cached bone references
  private spine: THREE.Object3D | null;
  private chest: THREE.Object3D | null;
  private neck: THREE.Object3D | null;
  private hips: THREE.Object3D | null;
  private lUpper: THREE.Object3D | null;
  private rUpper: THREE.Object3D | null;
  private lFore: THREE.Object3D | null;
  private rFore: THREE.Object3D | null;
  private lHand: THREE.Object3D | null;
  private rHand: THREE.Object3D | null;
  private lShoulder: THREE.Object3D | null;
  private rShoulder: THREE.Object3D | null;
  private lUpLeg: THREE.Object3D | null;
  private rUpLeg: THREE.Object3D | null;
  private lLowLeg: THREE.Object3D | null;
  private rLowLeg: THREE.Object3D | null;
  private lFoot: THREE.Object3D | null;
  private rFoot: THREE.Object3D | null;
  private baseHipsY = 0;

  private disposed = false;

  constructor(character: LoadedCharacter) {
    this.character = character;
    const h = character.vrm.humanoid;
    this.spine = h.getNormalizedBoneNode('spine');
    this.chest = h.getNormalizedBoneNode('chest');
    this.neck = h.getNormalizedBoneNode('neck');
    this.hips = h.getNormalizedBoneNode('hips');
    this.baseHipsY = this.hips?.position.y ?? 0;
    this.lUpper = h.getNormalizedBoneNode('leftUpperArm');
    this.rUpper = h.getNormalizedBoneNode('rightUpperArm');
    this.lFore = h.getNormalizedBoneNode('leftLowerArm');
    this.rFore = h.getNormalizedBoneNode('rightLowerArm');
    this.lHand = h.getNormalizedBoneNode('leftHand');
    this.rHand = h.getNormalizedBoneNode('rightHand');
    this.lShoulder = h.getNormalizedBoneNode('leftShoulder');
    this.rShoulder = h.getNormalizedBoneNode('rightShoulder');
    this.lUpLeg = h.getNormalizedBoneNode('leftUpperLeg');
    this.rUpLeg = h.getNormalizedBoneNode('rightUpperLeg');
    this.lLowLeg = h.getNormalizedBoneNode('leftLowerLeg');
    this.rLowLeg = h.getNormalizedBoneNode('rightLowerLeg');
    this.lFoot = h.getNormalizedBoneNode('leftFoot');
    this.rFoot = h.getNormalizedBoneNode('rightFoot');
  }

  setGesture(name: GestureName): void {
    this.gesture = name;
  }

  get currentGesture(): GestureName {
    return this.gesture;
  }

  /** Lock character into a seated base posture (chair/bench) while allowing upper-body gestures. */
  setSeated(on: boolean): void {
    this.seated = on;
  }

  /** Turn the body/head toward another character (the other speaker). */
  setTarget(other: LoadedCharacter | null): void {
    this.target = other;
  }

  update(dt: number): void {
    if (this.disposed) return;
    this.phase += dt;
    this.breathPhase += dt;
    this.weightPhase += dt;

    // Ease gesture blends toward targets (~0.35s => rate ~8).
    const rate = 8;
    for (const g of GESTURE_NAMES) {
      const target = g === this.gesture ? 1 : 0;
      this.blend[g] += (target - this.blend[g]) * (1 - Math.exp(-rate * dt));
      if (this.blend[g] < 0.001) this.blend[g] = 0;
    }

    // Compute the blended pose.
    const pose: GesturePose = { ...BASE_POSE };
    let speed = 0;
    let sitBlend = 0;
    let headPitchExtra = 0;
    for (const g of GESTURE_NAMES) {
      const w = this.blend[g];
      if (w <= 0) continue;
      const gp = { ...BASE_POSE, ...GESTURES[g] };
      speed += gp.gestureSpeed * w;
      sitBlend += gp.sit * w;
      headPitchExtra += gp.headPitchExtra * w;
      // Blend each numeric field.
      pose.lUpper = [
        lerp(pose.lUpper[0], gp.lUpper[0], w),
        lerp(pose.lUpper[1], gp.lUpper[1], w),
        lerp(pose.lUpper[2], gp.lUpper[2], w),
      ];
      pose.rUpper = [
        lerp(pose.rUpper[0], gp.rUpper[0], w),
        lerp(pose.rUpper[1], gp.rUpper[1], w),
        lerp(pose.rUpper[2], gp.rUpper[2], w),
      ];
      pose.lForeY = lerp(pose.lForeY, gp.lForeY, w);
      pose.rForeY = lerp(pose.rForeY, gp.rForeY, w);
      pose.lHand = lerp(pose.lHand, gp.lHand, w);
      pose.rHand = lerp(pose.rHand, gp.rHand, w);
      pose.shoulderL = lerp(pose.shoulderL, gp.shoulderL, w);
      pose.shoulderR = lerp(pose.shoulderR, gp.shoulderR, w);
      pose.spineX = lerp(pose.spineX, gp.spineX, w);
      pose.spineZ = lerp(pose.spineZ, gp.spineZ, w);
      pose.chestX = lerp(pose.chestX, gp.chestX, w);
    }
    speed = speed || 1;
    if (this.seated) sitBlend = 1;

    // --- Animated oscillations (scaled by gesture speed) ---
    const t = this.phase;
    const breath = Math.sin(this.breathPhase * 1.1) * 0.5 + 0.5; // 0..1
    const weightShift = Math.sin(this.weightPhase * 0.35); // -1..1, slow

    // --- Apply to bones ---
    this.applyArms(pose, t, speed, breath, dt);
    this.applyTorso(pose, breath, weightShift, sitBlend);
    this.applyLegs(sitBlend);
    this.applyTurn(dt);
    this.applyNeck(headPitchExtra);
  }

  private applyArms(pose: GesturePose, t: number, speed: number, breath: number, dt: number): void {
    // Smooth, natural multi-frequency motion (no sharp rectified corners).
    const smooth1 = Math.sin(t * 1.45 * speed) * 0.65 + Math.sin(t * 0.87 * speed + 1.1) * 0.35;
    const smooth2 = Math.sin(t * 1.25 * speed + 2.1) * 0.65 + Math.sin(t * 0.73 * speed + 0.4) * 0.35;
    const damp = 1 - Math.exp(-7 * dt);

    if (this.lUpper) {
      const beatL = this.blend.beat * smooth1 * 0.09;
      this.lUpper.rotation.x = lerp(this.lUpper.rotation.x, pose.lUpper[0] + breath * 0.015, damp);
      this.lUpper.rotation.y = lerp(this.lUpper.rotation.y, pose.lUpper[1] + beatL, damp);
      this.lUpper.rotation.z = lerp(this.lUpper.rotation.z, pose.lUpper[2] - beatL * 0.6, damp);
    }
    if (this.rUpper) {
      const beatR = this.blend.beat * smooth2 * 0.09;
      const waveOsc = this.blend.wave * Math.sin(t * 4.5) * 0.14;
      this.rUpper.rotation.x = lerp(this.rUpper.rotation.x, pose.rUpper[0] + breath * 0.015, damp);
      this.rUpper.rotation.y = lerp(this.rUpper.rotation.y, pose.rUpper[1] - beatR, damp);
      this.rUpper.rotation.z = lerp(this.rUpper.rotation.z, pose.rUpper[2] + beatR * 0.6 + waveOsc, damp);
    }
    if (this.lFore) {
      const beatForeL = this.blend.beat * smooth1 * 0.14;
      this.lFore.rotation.x = lerp(this.lFore.rotation.x, 0, damp);
      this.lFore.rotation.y = lerp(this.lFore.rotation.y, pose.lForeY - beatForeL, damp);
      this.lFore.rotation.z = lerp(this.lFore.rotation.z, 0, damp);
    }
    if (this.rFore) {
      const beatForeR = this.blend.beat * smooth2 * 0.14;
      const waveFore = this.blend.wave * Math.sin(t * 4.5 + 0.4) * 0.25;
      this.rFore.rotation.x = lerp(this.rFore.rotation.x, 0, damp);
      this.rFore.rotation.y = lerp(this.rFore.rotation.y, pose.rForeY + beatForeR, damp);
      this.rFore.rotation.z = lerp(this.rFore.rotation.z, waveFore, damp);
    }
    if (this.lHand) this.lHand.rotation.z = lerp(this.lHand.rotation.z, pose.lHand, damp);
    if (this.rHand) this.rHand.rotation.z = lerp(this.rHand.rotation.z, pose.rHand + this.blend.wave * Math.sin(t * 4.5) * 0.18, damp);
    if (this.lShoulder) this.lShoulder.rotation.z = lerp(this.lShoulder.rotation.z, pose.shoulderL - breath * 0.015, damp);
    if (this.rShoulder) this.rShoulder.rotation.z = lerp(this.rShoulder.rotation.z, pose.shoulderR + breath * 0.015, damp);
  }

  private applyTorso(pose: GesturePose, breath: number, weightShift: number, sitBlend: number): void {
    if (this.spine) {
      this.spine.rotation.x = pose.spineX + breath * 0.03 + sitBlend * 0.15;
      this.spine.rotation.z = pose.spineZ + weightShift * 0.02;
    }
    if (this.chest) {
      this.chest.rotation.x = pose.chestX + breath * 0.05;
    }
    if (this.hips) {
      // weight shift: slow lateral sway + slight rotation
      this.hips.rotation.z = weightShift * (sitBlend > 0.5 ? 0.015 : 0.04);
      this.hips.rotation.y = weightShift * (sitBlend > 0.5 ? 0.02 : 0.06);
      this.hips.position.y = this.baseHipsY - sitBlend * 0.38 + Math.abs(weightShift) * (sitBlend > 0.5 ? 0.004 : 0.01);
    }
  }

  private applyLegs(sitBlend: number): void {
    if (sitBlend <= 0.001) {
      // standing: subtle knee bend for a natural look
      const bend = 0.04;
      if (this.lUpLeg) this.lUpLeg.rotation.x = bend;
      if (this.rUpLeg) this.rUpLeg.rotation.x = bend;
      if (this.lLowLeg) this.lLowLeg.rotation.x = -bend * 0.5;
      if (this.rLowLeg) this.rLowLeg.rotation.x = -bend * 0.5;
      if (this.lFoot) this.lFoot.rotation.x = 0;
      if (this.rFoot) this.rFoot.rotation.x = 0;
      return;
    }
    // sitting: thighs forward (~90 deg), knees bent down cleanly.
    // VRM 0.x normalized bones face local -Z (baseYaw ~= PI), where +X swings legs forward;
    // VRM 1.0 normalized bones face local +Z (baseYaw ~= 0), where -X swings legs forward.
    const legSign = Math.abs(this.character.baseYaw) > 1 ? 1 : -1;
    if (this.lUpLeg) this.lUpLeg.rotation.x = lerp(0.04, legSign * 1.45, sitBlend);
    if (this.rUpLeg) this.rUpLeg.rotation.x = lerp(0.04, legSign * 1.45, sitBlend);
    if (this.lLowLeg) this.lLowLeg.rotation.x = lerp(-0.02, -legSign * 1.4, sitBlend);
    if (this.rLowLeg) this.rLowLeg.rotation.x = lerp(-0.02, -legSign * 1.4, sitBlend);
    if (this.lFoot) this.lFoot.rotation.x = lerp(0, legSign * 0.15, sitBlend);
    if (this.rFoot) this.rFoot.rotation.x = lerp(0, legSign * 0.15, sitBlend);
  }

  private applyTurn(dt: number): void {
    // Ease toward/away from the target.
    const targetAmount = this.target ? 1 : 0;
    this.turnAmount += (targetAmount - this.turnAmount) * (1 - Math.exp(-4 * dt));

    if (!this.target || this.turnAmount <= 0.001) return;

    // Compute yaw needed to face the target (in the character's local space).
    this.target.vrm.scene.getWorldPosition(this.targetWorld);
    this.targetWorld.y = 0;
    const selfPos = new THREE.Vector3();
    this.character.vrm.scene.getWorldPosition(selfPos);
    selfPos.y = 0;
    const toTarget = this.targetWorld.clone().sub(selfPos);
    if (toTarget.lengthSq() < 1e-6) return;

    // Compute small relative yaw from character's current forward toward target.
    const desiredYaw = Math.atan2(toTarget.x, toTarget.z);
    const bodyYaw = this.character.vrm.scene.rotation.y - this.character.baseYaw;
    let delta = desiredYaw - bodyYaw;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    const clamped = THREE.MathUtils.clamp(delta * 0.35, -0.3, 0.3);
    if (this.hips) {
      this.hips.rotation.y += clamped * this.turnAmount * 0.08;
    }
  }

  private applyNeck(headPitchExtra: number): void {
    // FaceRig owns the head; we add a small pitch via the neck for nods.
    if (this.neck && headPitchExtra > 0.001) {
      this.neck.rotation.x = headPitchExtra;
    } else if (this.neck) {
      this.neck.rotation.x *= 0.9;
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}