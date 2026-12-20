import type { MeshData, MeshHandle, TextureHandle } from 'hyperion-engine';
import type { Skeleton, SkeletonPose } from './skeleton';

export interface BoneAttachmentEntityLike {
  position(x: number, y: number, z?: number): unknown;
  rotation?(radians: number): unknown;
}

export interface BoneAttachmentOptions {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly offsetRotation?: number;
}

/**
 * Syncs any Hyperion `EntityHandle` (weapon, torch, light, hitbox) to a bone's
 * world transform with optional local offset.
 */
export class BoneAttachment {
  readonly pose: SkeletonPose;
  readonly boneIndex: number;
  readonly entity: BoneAttachmentEntityLike;
  offsetX: number;
  offsetY: number;
  offsetRotation: number;

  constructor(
    pose: SkeletonPose,
    bone: string | number,
    entity: BoneAttachmentEntityLike,
    opts: BoneAttachmentOptions = {},
  ) {
    this.pose = pose;
    this.boneIndex = typeof bone === 'number' ? bone : pose.skeleton.getBoneIndex(bone);
    this.entity = entity;
    this.offsetX = opts.offsetX ?? 0;
    this.offsetY = opts.offsetY ?? 0;
    this.offsetRotation = opts.offsetRotation ?? 0;
  }

  sync(): void {
    const off = this.boneIndex * 6;
    const w = this.pose.world;
    const wx = w[off + 0] * this.offsetX + w[off + 2] * this.offsetY + w[off + 4];
    const wy = w[off + 1] * this.offsetX + w[off + 3] * this.offsetY + w[off + 5];
    this.entity.position(wx, wy);
    if (this.entity.rotation) {
      const rot = Math.atan2(w[off + 1], w[off + 0]) + this.offsetRotation;
      this.entity.rotation(rot);
    }
  }
}

export interface BoneWeight {
  readonly bone: number;
  readonly weight: number;
}

export interface SkinnedVertexDef {
  readonly x: number;
  readonly y: number;
  /** Top-left image space UV (`v=0` top, `v=1` bottom). Converted to `1 - v` for `Mesh2D`. */
  readonly u: number;
  readonly v: number;
  readonly color?: readonly [number, number, number, number];
  /** Up to 4 bone influences (automatically normalized). */
  readonly weights: readonly BoneWeight[];
}

export interface SkinnedMeshDef {
  readonly vertices: readonly SkinnedVertexDef[];
  readonly indices: Uint16Array | Uint32Array;
}

export interface SkinnedMeshEngineLike {
  createMesh(data: MeshData): MeshHandle;
  updateMesh(handle: MeshHandle, data: MeshData): boolean;
  destroyMesh(handle: MeshHandle): boolean;
  spawn(opts?: { mode?: '2d' | '3d' }): SkinnedMeshEntityLike;
}

export interface SkinnedMeshEntityLike {
  mesh2D(handle: MeshHandle): this;
  texture(handle: TextureHandle): this;
  boundingRadius(radius: number): this;
  transparent(): this;
  position(x: number, y: number, z?: number): this;
  depth(d: number): this;
  destroy(): void;
}

/**
 * 2D linear-blend skinned mesh rendered as a single Hyperion `Mesh2D` draw call.
 * All skinning math writes directly into pre-allocated typed arrays (zero per-frame allocations).
 */
export class SkinnedMesh2D implements Disposable {
  readonly skeleton: Skeleton;
  readonly pose: SkeletonPose;
  readonly meshHandle: MeshHandle;
  readonly entity: SkinnedMeshEntityLike;

  private readonly engine: SkinnedMeshEngineLike;
  private readonly vertexCount: number;
  private readonly restXY: Float32Array;
  private readonly boneIndices: Uint16Array; // 4 per vertex
  private readonly boneWeights: Float32Array; // 4 per vertex
  private readonly gpuVertices: Float32Array; // 8 per vertex (posX, posY, u, v, r, g, b, a)
  private readonly indices: Uint16Array | Uint32Array;
  private readonly skinMatrices: Float32Array; // 6 per bone (world * inverseBind)
  private lastRadius = 0;
  private disposed = false;

  constructor(
    engine: SkinnedMeshEngineLike,
    skeleton: Skeleton,
    pose: SkeletonPose,
    texture: TextureHandle,
    def: SkinnedMeshDef,
  ) {
    this.engine = engine;
    this.skeleton = skeleton;
    this.pose = pose;
    this.vertexCount = def.vertices.length;
    this.restXY = new Float32Array(this.vertexCount * 2);
    this.boneIndices = new Uint16Array(this.vertexCount * 4);
    this.boneWeights = new Float32Array(this.vertexCount * 4);
    this.gpuVertices = new Float32Array(this.vertexCount * 8);
    this.indices = def.indices;
    this.skinMatrices = new Float32Array(skeleton.boneCount * 6);

    for (let i = 0; i < this.vertexCount; i++) {
      const vd = def.vertices[i];
      this.restXY[i * 2 + 0] = vd.x;
      this.restXY[i * 2 + 1] = vd.y;

      const c = vd.color ?? [1, 1, 1, 1];
      const vo = i * 8;
      this.gpuVertices[vo + 2] = vd.u;
      // Mesh2D uses sampleTierOrWhite which flips v -> (1 - v)
      this.gpuVertices[vo + 3] = 1 - vd.v;
      this.gpuVertices[vo + 4] = c[0];
      this.gpuVertices[vo + 5] = c[1];
      this.gpuVertices[vo + 6] = c[2];
      this.gpuVertices[vo + 7] = c[3];

      const influenceCount = Math.min(4, vd.weights.length);
      let wSum = 0;
      for (let k = 0; k < influenceCount; k++) {
        wSum += Math.max(0, vd.weights[k].weight);
      }
      const invSum = wSum > 1e-6 ? 1 / wSum : 0;
      for (let k = 0; k < influenceCount; k++) {
        this.boneIndices[i * 4 + k] = vd.weights[k].bone;
        this.boneWeights[i * 4 + k] = Math.max(0, vd.weights[k].weight) * invSum;
      }
    }

    const radius = this.computeDeformedVertices();
    this.lastRadius = radius;
    this.meshHandle = engine.createMesh({ vertices: this.gpuVertices, indices: this.indices });
    this.entity = engine
      .spawn({ mode: '2d' })
      .mesh2D(this.meshHandle)
      .texture(texture)
      .boundingRadius(radius)
      .transparent();
  }

  /** Recompute skinning from current `pose` and upload via `engine.updateMesh`. */
  update(): void {
    if (this.disposed) return;
    const radius = this.computeDeformedVertices();
    this.engine.updateMesh(this.meshHandle, { vertices: this.gpuVertices, indices: this.indices });
    if (radius > this.lastRadius * 1.1 || radius < this.lastRadius * 0.7) {
      this.lastRadius = radius;
      this.entity.boundingRadius(radius);
    }
  }

  private computeDeformedVertices(): number {
    const boneCount = this.skeleton.boneCount;
    const w = this.pose.world;
    const inv = this.skeleton.inverseBind;
    const sm = this.skinMatrices;

    // skinMatrix = world * inverseBind (2x3 affine)
    for (let i = 0; i < boneCount; i++) {
      const o = i * 6;
      const wa = w[o + 0], wb = w[o + 1], wc = w[o + 2], wd = w[o + 3], wtx = w[o + 4], wty = w[o + 5];
      const ia = inv[o + 0], ib = inv[o + 1], ic = inv[o + 2], id = inv[o + 3], itx = inv[o + 4], ity = inv[o + 5];
      sm[o + 0] = wa * ia + wc * ib;
      sm[o + 1] = wb * ia + wd * ib;
      sm[o + 2] = wa * ic + wc * id;
      sm[o + 3] = wb * ic + wd * id;
      sm[o + 4] = wa * itx + wc * ity + wtx;
      sm[o + 5] = wb * itx + wd * ity + wty;
    }

    let maxRadSq = 0;
    const gpu = this.gpuVertices;
    const rest = this.restXY;
    const bi = this.boneIndices;
    const bw = this.boneWeights;

    for (let i = 0; i < this.vertexCount; i++) {
      const rx = rest[i * 2 + 0];
      const ry = rest[i * 2 + 1];
      let px = 0;
      let py = 0;
      const bo = i * 4;
      for (let k = 0; k < 4; k++) {
        const wt = bw[bo + k];
        if (wt <= 0) continue;
        const mo = bi[bo + k] * 6;
        px += (sm[mo + 0] * rx + sm[mo + 2] * ry + sm[mo + 4]) * wt;
        py += (sm[mo + 1] * rx + sm[mo + 3] * ry + sm[mo + 5]) * wt;
      }
      gpu[i * 8 + 0] = px;
      gpu[i * 8 + 1] = py;
      const r2 = px * px + py * py;
      if (r2 > maxRadSq) maxRadSq = r2;
    }

    return Math.max(0.5, Math.sqrt(maxRadSq) + 0.1);
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.entity.destroy();
    this.engine.destroyMesh(this.meshHandle);
  }

  [Symbol.dispose](): void {
    this.destroy();
  }
}

export interface RibbonSkinnedMeshOptions {
  readonly boneCount: number;
  readonly segmentLength: number;
  readonly widthStart: number;
  readonly widthEnd: number;
  readonly uvRect?: readonly [number, number, number, number];
  readonly color?: readonly [number, number, number, number];
}

/**
 * Helper generating a multi-segment ribbon {@link SkinnedMeshDef} oriented along
 * local +X (ideal for cloaks, capes, banners, tails, and tentacles).
 */
export function createRibbonSkinnedMesh(opts: RibbonSkinnedMeshOptions): SkinnedMeshDef {
  const segs = Math.max(1, opts.boneCount - 1);
  const [u0, v0, u1, v1] = opts.uvRect ?? [0, 0, 1, 1];
  const color = opts.color ?? [1, 1, 1, 1];
  const vertices: SkinnedVertexDef[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const x = i * opts.segmentLength;
    const hw = (opts.widthStart + (opts.widthEnd - opts.widthStart) * t) * 0.5;
    const u = u0 + (u1 - u0) * t;
    const weights: BoneWeight[] = i === 0
      ? [{ bone: 0, weight: 1 }]
      : i === segs
        ? [{ bone: segs, weight: 1 }]
        : [{ bone: i - 1, weight: 0.35 }, { bone: i, weight: 0.65 }];

    vertices.push({ x, y: hw, u, v: v0, color, weights });
    vertices.push({ x, y: -hw, u, v: v1, color, weights });

    if (i < segs) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, d, c, a, b, d);
    }
  }

  return { vertices, indices: new Uint16Array(indices) };
}
