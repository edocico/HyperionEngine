export interface BoneDef {
  readonly name: string;
  /** Parent bone index (`-1` for root). Must be strictly less than this bone's index. */
  readonly parent: number;
  readonly length: number;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
}

/**
 * Immutable 2D skeleton hierarchy with precomputed inverse bind matrices
 * (stored flat as 6 floats `[a, b, c, d, tx, ty]` per bone for zero-alloc LBS).
 */
export class Skeleton {
  readonly bones: readonly BoneDef[];
  readonly boneCount: number;
  readonly nameToIndex: ReadonlyMap<string, number>;
  /** Flat inverse bind matrices (`a, b, c, d, tx, ty`, 6 floats/bone). */
  readonly inverseBind: Float32Array;

  constructor(bones: readonly BoneDef[]) {
    const map = new Map<string, number>();
    for (let i = 0; i < bones.length; i++) {
      const b = bones[i];
      if (b.parent >= i) {
        throw new Error(`Skeleton bones must be in topological order (bone '${b.name}' index ${i} has parent ${b.parent})`);
      }
      if (b.parent < -1) {
        throw new Error(`Invalid parent index ${b.parent} on bone '${b.name}'`);
      }
      map.set(b.name, i);
    }
    this.bones = bones;
    this.boneCount = bones.length;
    this.nameToIndex = map;
    this.inverseBind = new Float32Array(this.boneCount * 6);

    // Compute bind pose world matrices then invert each 2x3 affine matrix
    const tmpPose = new SkeletonPose(this);
    tmpPose.updateWorldTransforms();
    for (let i = 0; i < this.boneCount; i++) {
      const off = i * 6;
      const a = tmpPose.world[off + 0];
      const b = tmpPose.world[off + 1];
      const c = tmpPose.world[off + 2];
      const d = tmpPose.world[off + 3];
      const tx = tmpPose.world[off + 4];
      const ty = tmpPose.world[off + 5];
      const det = a * d - b * c;
      if (Math.abs(det) < 1e-8) {
        this.inverseBind[off + 0] = 1;
        this.inverseBind[off + 3] = 1;
      } else {
        const invDet = 1 / det;
        this.inverseBind[off + 0] = d * invDet;
        this.inverseBind[off + 1] = -b * invDet;
        this.inverseBind[off + 2] = -c * invDet;
        this.inverseBind[off + 3] = a * invDet;
        this.inverseBind[off + 4] = (c * ty - d * tx) * invDet;
        this.inverseBind[off + 5] = (b * tx - a * ty) * invDet;
      }
    }
  }

  getBoneIndex(name: string): number {
    const idx = this.nameToIndex.get(name);
    if (idx === undefined) throw new Error(`Skeleton: unknown bone '${name}'`);
    return idx;
  }
}

/**
 * Mutable SoA pose buffer for a {@link Skeleton}. All transform updates operate
 * purely in flat `Float32Array`s with zero per-frame allocations.
 */
export class SkeletonPose {
  readonly skeleton: Skeleton;
  readonly localX: Float32Array;
  readonly localY: Float32Array;
  readonly localRot: Float32Array;
  readonly localScaleX: Float32Array;
  readonly localScaleY: Float32Array;
  /** Flat 2x3 affine world matrices: `[a, b, c, d, tx, ty]` (`x' = a*x + c*y + tx`, `y' = b*x + d*y + ty`). */
  readonly world: Float32Array;

  constructor(skeleton: Skeleton) {
    this.skeleton = skeleton;
    const n = skeleton.boneCount;
    this.localX = new Float32Array(n);
    this.localY = new Float32Array(n);
    this.localRot = new Float32Array(n);
    this.localScaleX = new Float32Array(n);
    this.localScaleY = new Float32Array(n);
    this.world = new Float32Array(n * 6);
    this.resetToBindPose();
    this.updateWorldTransforms();
  }

  resetToBindPose(): void {
    const bones = this.skeleton.bones;
    for (let i = 0; i < bones.length; i++) {
      const b = bones[i];
      this.localX[i] = b.x;
      this.localY[i] = b.y;
      this.localRot[i] = b.rotation;
      this.localScaleX[i] = b.scaleX ?? 1;
      this.localScaleY[i] = b.scaleY ?? 1;
    }
  }

  setLocalPosition(boneIdx: number, x: number, y: number): void {
    this.localX[boneIdx] = x;
    this.localY[boneIdx] = y;
  }

  setLocalRotation(boneIdx: number, radians: number): void {
    this.localRot[boneIdx] = radians;
  }

  setLocalScale(boneIdx: number, sx: number, sy: number): void {
    this.localScaleX[boneIdx] = sx;
    this.localScaleY[boneIdx] = sy;
  }

  /** Recompute all world matrices in topological order (zero allocations). */
  updateWorldTransforms(): void {
    const bones = this.skeleton.bones;
    const world = this.world;
    for (let i = 0; i < bones.length; i++) {
      const cos = Math.cos(this.localRot[i]);
      const sin = Math.sin(this.localRot[i]);
      const sx = this.localScaleX[i];
      const sy = this.localScaleY[i];
      const la = cos * sx;
      const lb = sin * sx;
      const lc = -sin * sy;
      const ld = cos * sy;
      const lx = this.localX[i];
      const ly = this.localY[i];

      const off = i * 6;
      const p = bones[i].parent;
      if (p < 0) {
        world[off + 0] = la;
        world[off + 1] = lb;
        world[off + 2] = lc;
        world[off + 3] = ld;
        world[off + 4] = lx;
        world[off + 5] = ly;
      } else {
        const poff = p * 6;
        const pa = world[poff + 0];
        const pb = world[poff + 1];
        const pc = world[poff + 2];
        const pd = world[poff + 3];
        const ptx = world[poff + 4];
        const pty = world[poff + 5];

        world[off + 0] = pa * la + pc * lb;
        world[off + 1] = pb * la + pd * lb;
        world[off + 2] = pa * lc + pc * ld;
        world[off + 3] = pb * lc + pd * ld;
        world[off + 4] = pa * lx + pc * ly + ptx;
        world[off + 5] = pb * lx + pd * ly + pty;
      }
    }
  }

  getWorldPosition(boneIdx: number, out: [number, number] = [0, 0]): [number, number] {
    const off = boneIdx * 6;
    out[0] = this.world[off + 4];
    out[1] = this.world[off + 5];
    return out;
  }

  getWorldRotation(boneIdx: number): number {
    const off = boneIdx * 6;
    return Math.atan2(this.world[off + 1], this.world[off + 0]);
  }
}

/** Normalize angle into `[-PI, PI]`. */
export function wrapAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/** Shortest-arc angular interpolation between `from` and `to`. */
export function lerpAngle(from: number, to: number, t: number): number {
  return from + wrapAngle(to - from) * t;
}

/**
 * Analytic 2-bone inverse kinematics solver (law of cosines).
 *
 * Updates `upperIdx` and `lowerIdx` local rotations and refreshes world transforms.
 * Clamps unreachable targets cleanly to full/minimum extension.
 */
export function solveTwoBoneIK(
  pose: SkeletonPose,
  upperIdx: number,
  lowerIdx: number,
  targetX: number,
  targetY: number,
  bendDirection: 1 | -1 = 1,
  mix = 1,
): void {
  const clampedMix = Math.max(0, Math.min(1, mix));
  if (clampedMix <= 0) return;

  pose.updateWorldTransforms();
  const l1 = Math.max(1e-4, pose.skeleton.bones[upperIdx].length);
  const l2 = Math.max(1e-4, pose.skeleton.bones[lowerIdx].length);

  const uOff = upperIdx * 6;
  const ux = pose.world[uOff + 4];
  const uy = pose.world[uOff + 5];
  const dx = targetX - ux;
  const dy = targetY - uy;
  const rawDist = Math.hypot(dx, dy);
  const minDist = Math.max(1e-6, Math.abs(l1 - l2));
  const maxDist = l1 + l2;
  const dist = Math.max(minDist, Math.min(maxDist, rawDist));

  const baseAngle = Math.atan2(dy, dx);
  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist)));
  const cosB = Math.max(-1, Math.min(1, (l1 * l1 + l2 * l2 - dist * dist) / (2 * l1 * l2)));
  const alpha = Math.acos(cosA);
  const beta = Math.acos(cosB);

  const desiredUpperWorld = baseAngle + bendDirection * alpha;
  const desiredLowerLocal = -bendDirection * (Math.PI - beta);

  const parentIdx = pose.skeleton.bones[upperIdx].parent;
  const parentWorldRot = parentIdx >= 0 ? pose.getWorldRotation(parentIdx) : 0;
  const desiredUpperLocal = wrapAngle(desiredUpperWorld - parentWorldRot);

  pose.localRot[upperIdx] = lerpAngle(pose.localRot[upperIdx], desiredUpperLocal, clampedMix);
  pose.localRot[lowerIdx] = lerpAngle(pose.localRot[lowerIdx], desiredLowerLocal, clampedMix);
  pose.updateWorldTransforms();
}
