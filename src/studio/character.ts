/**
 * VRM character loading (VRM 0.x and 1.0 via @pixiv/three-vrm).
 *
 * Adding a new cast member = drop a .vrm into assets/characters/ and add an
 * entry to characters.json; nothing in this file needs to change.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRM, VRMUtils } from '@pixiv/three-vrm';

export interface CharacterEntry {
  id: string;
  name: string;
  url: string;
  voice: string;
}

export interface LoadedCharacter {
  id: string;
  name: string;
  vrm: VRM;
  /** Normalized head bone (safe to rotate additively for sway/nods). */
  head: THREE.Object3D | null;
  neck: THREE.Object3D | null;
  /** Base Y rotation applied by VRMUtils.rotateVRM0 (PI for VRM 0.x, 0 for VRM 1.0). */
  baseYaw: number;
  /** World-space horizontal forward unit vector (direction the character's face points). */
  getForwardDirection(target: THREE.Vector3): THREE.Vector3;
  /** Call every frame with delta seconds. */
  update(delta: number): void;
  dispose(): void;
}

let cachedManifest: CharacterEntry[] | null = null;

/**
 * Load the character manifest. Prefers /api/characters (which auto-discovers
 * any .vrm dropped into assets/characters/) and falls back to the static
 * /characters.json file.
 */
export async function loadCharacterManifest(): Promise<CharacterEntry[]> {
  if (cachedManifest) return cachedManifest;
  try {
    const res = await fetch('/api/characters');
    if (res.ok) {
      const data = (await res.json()) as { characters?: CharacterEntry[] } | CharacterEntry[];
      const list = Array.isArray(data) ? data : data.characters;
      if (Array.isArray(list) && list.length > 0) {
        cachedManifest = list;
        return cachedManifest;
      }
    }
  } catch {
    // fall through to the static manifest
  }
  const res = await fetch('/characters.json');
  if (!res.ok) throw new Error(`characters.json: HTTP ${res.status}`);
  cachedManifest = (await res.json()) as CharacterEntry[];
  return cachedManifest;
}

export async function loadCharacter(entry: CharacterEntry): Promise<LoadedCharacter> {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  const gltf = await loader.loadAsync(entry.url);
  const vrm = gltf.userData.vrm as VRM | undefined;
  if (!vrm) throw new Error(`${entry.url} is not a valid VRM`);

  // Orientation: VRM 0.x models face -Z while VRM 1.0 models face +Z.
  // rotateVRM0 rotates only VRM 0.x by 180 deg so all characters face +Z (toward our camera).
  VRMUtils.rotateVRM0(vrm);
  const baseYaw = vrm.scene.rotation.y;

  // Relax arms out of T-pose into a natural standing posture.
  const leftUpperArm = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
  const rightUpperArm = vrm.humanoid.getNormalizedBoneNode('rightUpperArm');
  if (leftUpperArm) leftUpperArm.rotation.z = 1.18;
  if (rightUpperArm) rightUpperArm.rotation.z = -1.18;

  // Sensible defaults for a studio stage.
  vrm.scene.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      obj.frustumCulled = false;
    }
  });

  const head = vrm.humanoid.getNormalizedBoneNode('head');
  const neck = vrm.humanoid.getNormalizedBoneNode('neck');

  return {
    id: entry.id,
    name: entry.name,
    vrm,
    head,
    neck,
    baseYaw,
    getForwardDirection(target: THREE.Vector3) {
      // At rotation.y === baseYaw, the character faces +Z.
      const worldYaw = vrm.scene.rotation.y - baseYaw;
      return target.set(Math.sin(worldYaw), 0, Math.cos(worldYaw)).normalize();
    },
    update(delta: number) {
      vrm.update(delta);
    },
    dispose() {
      VRMUtils.deepDispose(vrm.scene);
    },
  };
}

/** World-space position of a character's head (for camera framing / lookAt). */
export function getHeadWorldPosition(character: LoadedCharacter, target: THREE.Vector3): THREE.Vector3 {
  if (character.head) {
    character.head.getWorldPosition(target);
  } else {
    character.vrm.scene.getWorldPosition(target);
    target.y += 1.4; // fallback: roughly head height
  }
  return target;
}