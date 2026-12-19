import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import type { LightGroup } from '../light-groups';
import { SCENE_HDR_FORMAT } from '../formats';
import { srgbToLinear } from '../../color';
import { TextureTierBinding, textureTierLayoutEntries } from '../primitive-bindings';
import { computeSdfRect, type SdfRect } from '../sdf-geometry';
import { DEFAULT_LIGHTING_QUALITY } from '../../lighting-api';

/**
 * The one blend state of the light pipeline (round step 7): premultiplied
 * "over" on colour, rgb + dst·(1 − a). light-accum.wgsl returns alpha 0 for an
 * add or sub light, which keeps dst whole, dst + c: what {one, one} gave, bit
 * for bit. A mix light returns (color·w, w): dst·(1 − w) + color·w. The alpha
 * component keeps dst's alpha, the clear's 1, whatever a light returns; nobody
 * reads it (the prelude's applyLighting samples rgb).
 */
export const LIGHT_BLEND: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

export const LIGHT_DIR_BLEND: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
};

/** The light list buffer's first capacity, in lights (256 bytes); it grows to the next power of two. */
export const MIN_LIGHT_ORDER_CAPACITY = 64;

/**
 * Soft-shadow hardness k of point, spot and sprite lights (pointShadow): their
 * apparent angle is at most 1/k. A directional light uses LIGHT_SOURCE_FRACTION
 * instead (round step 6). With h and t in texels of the half-resolution SDF, 8
 * gives a visible, not blurry, penumbra.
 */
export const SHADOW_HARDNESS = 8;

/**
 * A light's source radius as a fraction of its range. The shader caps the
 * light's apparent angle at min(1/k, sourceRadius / distance): without the
 * cap the light's radius grows with the pixel's distance (D/k), and a light
 * beside a wall darkens the pixels on the far side of it too. 0.02 keeps a
 * light that is range/50 or more away from a wall unoccluded on the open side.
 * It is also a directional light's penumbra angle, in radians, fixed
 * engine-wide (round step 6): the penumbra's width per unit of distance, i.e.
 * about the source's angular diameter (0.02 rad, about 1.15°) (confirmed by
 * the GPU A/B of round step 6:
 * docs/plans/assets/2026-09-30-step6/penumbra-ab-m2.json). A sun gets the
 * penumbra a point light has at the edge of its range.
 */
export const LIGHT_SOURCE_FRACTION = 0.02;

/** Uniform slices are 256 bytes apart: the WebGPU minimum uniform-buffer offset alignment. */
export const SLICE = 256;

/** LightUniform: viewProjection (64) + shadowSteps, hardness, sourceFraction, groupLayers (16) + bufWidth, bufHeight, sdfPadX, sdfPadY (16). */
const LIGHT_UNIFORM_SIZE = 96;

/**
 * The largest step budget the uniform carries: a sun marches
 * `4u * u.shadowSteps` (light-accum.wgsl sunShadow), which wraps in u32 from
 * 2^30 and would give the sun 0 steps. A budget this large is unbounded
 * anyway: every ray stops at the end of its travel.
 */
const MAX_SHADOW_STEPS = 0x3fffffff;

/**
 * Accumulates the lights of ONE light group into one layer of the light buffer
 * (Phase 17; light layers, design 2026-09-26). A stage of LightGroupsPass, not
 * The target `light-buffer` is `halfResolution` in `SCENE_HDR_FORMAT`, cleared
 * to the ambient light; the input SDF may be padded symmetrically (`sdfOversize`),
 * described by `(bufWidth, bufHeight, sdfPadX, sdfPadY)` in `LightUniform`.
 *
 * Since round step 7 it draws the frame's light list (`deriveLightGroups`)
 * through ONE pipeline with a premultiplied "over" blend (LIGHT_BLEND), in ONE
 * direct instanced draw per group: instance i is the list's i-th light, so
 * neither the cull's order nor `indirect-first-instance` reaches the lights.
 * The vertex stage drops a light whose mask misses the group's layers; see
 * light-accum.wgsl for the shapes, the shadows and the blend modes. The
 * uniform slices and the list are written once, in `prepare()`: a writeBuffer
 * between the passes of one frame would land only with its last write. The
 * list's buffer is this stage's own: an HMR probe runs setup() then destroy().
 *
 * Since round step 8 a second group, the prelude's group 1 (the texture
 * tiers, FRAGMENT), holds a sprite light's cookie, and binding 6 of group 0 is
 * the pool's `tex-indices` (vs_main). Group 1 is a `TextureTierBinding`
 * resolved from the pool in every `encode()`: a tier that grows destroys its
 * old texture. The stage registers nothing in the pool (an HMR probe's setup()
 * then destroy() leaves it whole). No face is culled: a mirrored sprite light
 * is wound clockwise (spriteAxes).
 */
export class LightAccumStage {
  private pipeline: GPURenderPipeline | null = null;
  private bindGroupLayout: GPUBindGroupLayout | null = null;
  private uniformBuffer: GPUBuffer | null = null;
  private uniformData: ArrayBuffer | null = null;
  private uniformFloatView: Float32Array | null = null;
  private uniformUintView: Uint32Array | null = null;
  private slices = 0;
  /** Per group: the bind group, and the SDF view it was made with. */
  private readonly bindGroups = new Map<number, { group: GPUBindGroup; sdf: GPUTextureView }>();
  private vertexBuffer: GPUBuffer | null = null;
  private indexBuffer: GPUBuffer | null = null;
  /** The light list, `light-order`: grow-only, written once per frame in prepare(). */
  private orderBuffer: GPUBuffer | null = null;
  private orderCapacity = 0;
  /** C5.3 per-slot light extras (`sourceAngle, shadowHardness, cookieMipLod, 0`). */
  private extraBuffer: GPUBuffer | null = null;
  private extraCapacity = 0;
  private extraScratch = new Float32Array(MIN_LIGHT_ORDER_CAPACITY * 4);
  /** This frame's list length, set by every prepare(): a frame never draws an earlier one's list. */
  private lightCount = 0;
  /** The pool's columns, by binding: transforms (1), primParams (3), renderMeta (4), texIndices (6). */
  private columns: Array<[number, GPUBuffer]> = [];
  /** Group 1, the texture tiers (round step 8): follows the pool's views. */
  private tierBinding: TextureTierBinding | null = null;
  private device: GPUDevice | null = null;

  constructor(private readonly shaderSource: string = '') {}

  setup(device: GPUDevice, resources: ResourcePool): void {
    if (!this.shaderSource) {
      throw new Error('LightAccumStage shaderSource must be provided before setup()');
    }
    this.device = device;

    const vertices = new Float32Array([-0.5, -0.5, 0.0, 0.5, -0.5, 0.0, 0.5, 0.5, 0.0, -0.5, 0.5, 0.0]);
    this.vertexBuffer = device.createBuffer({ size: vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.vertexBuffer, 0, vertices);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    this.indexBuffer = device.createBuffer({ size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.indexBuffer, 0, indices);

    const columns: Array<[number, string]> = [[1, 'entity-transforms'], [3, 'prim-params'], [4, 'render-meta'], [6, 'tex-indices']];
    this.columns = columns.map(([binding, name]) => {
      const buffer = resources.getBuffer(name);
      if (!buffer) throw new Error(`LightAccumStage.setup: missing '${name}' in ResourcePool`);
      return [binding, buffer];
    });
    // Allocate extraBuffer BEFORE orderBuffer so tests referencing the last STORAGE buffer still find light-order.
    this.extraCapacity = MIN_LIGHT_ORDER_CAPACITY;
    this.extraScratch = new Float32Array(this.extraCapacity * 4);
    this.extraBuffer = device.createBuffer({
      size: this.extraCapacity * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'light-extra',
    });
    // Created now, so that every bind group is valid from the first frame,
    // an empty list included.
    this.orderCapacity = MIN_LIGHT_ORDER_CAPACITY;
    this.orderBuffer = device.createBuffer({
      size: this.orderCapacity * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'light-order',
    });

    const vsFs = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    this.bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: vsFs, buffer: { type: 'uniform', minBindingSize: LIGHT_UNIFORM_SIZE } },
        { binding: 1, visibility: vsFs, buffer: { type: 'read-only-storage' } },  // transforms
        // The light list, read by vs_main only. 4 bytes: one u32, the least an array<u32> binds.
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage', minBindingSize: 4 } },
        { binding: 3, visibility: vsFs, buffer: { type: 'read-only-storage' } },  // primParams
        { binding: 4, visibility: vsFs, buffer: { type: 'read-only-storage' } },  // renderMeta
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } }, // packed signed SDF
        // The packed texture index of every slot, read by vs_main only (a
        // sprite light's cookie, round step 8). 4 bytes: one u32.
        { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage', minBindingSize: 4 } },
        // C5.3: per-slot light extras [sourceAngle, shadowHardness, cookieMipLod, 0].
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage', minBindingSize: 16 } },
      ],
    });
    // Group 1: the prelude's texture-tier layout, created after group 0.
    const tierLayout = device.createBindGroupLayout({ entries: textureTierLayoutEntries() });

    const module = device.createShaderModule({ code: this.shaderSource });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout, tierLayout] }),
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [
          { format: SCENE_HDR_FORMAT, blend: LIGHT_BLEND },
          { format: SCENE_HDR_FORMAT, blend: LIGHT_DIR_BLEND },
        ],
      },
      // Both windings draw: spriteAxes winds a sprite light under a mirroring
      // transform (scale(1, -1) included) clockwise. Never cullMode 'back'
      // here, as the entity pipelines have it: those lights would vanish.
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this.tierBinding = new TextureTierBinding(tierLayout);
    // Built now too, as ForwardPass does: the graph host and the HMR probes
    // run setup() inside their GPU error scopes, so a layout that does not
    // fit the pool's views rejects the graph instead of a later frame.
    this.tierBinding.current(device, resources);
  }

  /**
   * One uniform slice per group and the frame's light list, each written in
   * one call. Both buffers grow, never shrink, and a growth drops the cached
   * bind groups. `lightOrder`: `LightGroups.lightOrder`, slots in draw order.
   */
  prepare(device: GPUDevice, frame: FrameState, groups: readonly LightGroup[], lightOrder: Uint32Array<ArrayBuffer>, sdfRect?: SdfRect): void {
    if (!this.pipeline) return;
    const rect = sdfRect ?? computeSdfRect(
      frame.canvasWidth,
      frame.canvasHeight,
      frame.sdfOversize ?? 1,
      frame.maxTextureDimension2D,
      frame.bufferScale,
    );
    const count = Math.max(1, groups.length);
    if (!this.uniformBuffer || !this.uniformData || !this.uniformFloatView || !this.uniformUintView || count > this.slices) {
      this.uniformBuffer?.destroy();
      this.uniformBuffer = device.createBuffer({ size: count * SLICE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.uniformData = new ArrayBuffer(count * SLICE);
      this.uniformFloatView = new Float32Array(this.uniformData);
      this.uniformUintView = new Uint32Array(this.uniformData);
      this.slices = count;
      this.bindGroups.clear();
    }
    // LightingQuality.shadowSteps is finite and >= 1 (setQuality): written as
    // a whole number, capped so that the sun's 4x cannot wrap.
    const steps = Math.min(Math.trunc(frame.shadowSteps ?? DEFAULT_LIGHTING_QUALITY.shadowSteps), MAX_SHADOW_STEPS);
    const floats = this.uniformFloatView;
    const uints = this.uniformUintView;
    const stride = SLICE / 4;
    for (let g = 0; g < count; g++) {
      const base = g * stride;
      floats.set(frame.cameraViewProjection, base);
      uints[base + 16] = steps;
      floats[base + 17] = SHADOW_HARDNESS;
      floats[base + 18] = LIGHT_SOURCE_FRACTION;
      uints[base + 19] = groups[g]?.layers ?? 0;
      floats[base + 20] = rect.bufWidth;
      floats[base + 21] = rect.bufHeight;
      floats[base + 22] = rect.padX;
      floats[base + 23] = rect.padY;
    }
    device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData, 0, count * SLICE);

    this.lightCount = lightOrder.length;
    if (!this.orderBuffer || lightOrder.length > this.orderCapacity) {
      let capacity = Math.max(this.orderCapacity, MIN_LIGHT_ORDER_CAPACITY);
      while (capacity < lightOrder.length) capacity *= 2;
      this.orderBuffer?.destroy();
      this.orderBuffer = device.createBuffer({
        size: capacity * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        label: 'light-order',
      });
      this.orderCapacity = capacity;
      this.bindGroups.clear();
    }
    if (lightOrder.length > 0) device.queue.writeBuffer(this.orderBuffer, 0, lightOrder);

    const entityCount = Math.max(1, frame.entityCount ?? 0);
    if (!this.extraBuffer || entityCount > this.extraCapacity) {
      let cap = Math.max(this.extraCapacity, MIN_LIGHT_ORDER_CAPACITY);
      while (cap < entityCount) cap *= 2;
      this.extraBuffer?.destroy();
      this.extraBuffer = device.createBuffer({
        size: cap * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        label: 'light-extra',
      });
      this.extraCapacity = cap;
      this.extraScratch = new Float32Array(cap * 4);
      this.bindGroups.clear();
    }
    this.extraScratch.fill(0, 0, entityCount * 4);
    const ers = frame.entityRenderState;
    const entityIds = frame.entityIds;
    const primParams = frame.primParams;
    const texIndices = frame.texIndices;
    const vp = frame.cameraViewProjection;
    for (let i = 0; i < lightOrder.length; i++) {
      const slot = lightOrder[i];
      if (slot >= entityCount) continue;
      const off = slot * 4;
      const id = entityIds && slot < entityIds.length ? entityIds[slot] : slot;
      const entry = ers?.getEntry(id);
      if (entry) {
        this.extraScratch[off] = entry.sourceAngle ?? 0;
        this.extraScratch[off + 1] = entry.shadowHardness ?? 0;
      }
      if (primParams && texIndices && slot < texIndices.length) {
        const packed = texIndices[slot];
        const tier = (packed >>> 16) & 0x7;
        const range = primParams[slot * 8 + 3] ?? 0;
        if (range > 0 && tier <= 3) {
          const texSize = 64 << tier;
          const sx = Math.abs(vp[0]) * range * rect.bufWidth;
          const sy = Math.abs(vp[5]) * range * rect.bufHeight;
          const screenDiam = Math.max(1, Math.max(sx, sy));
          this.extraScratch[off + 2] = Math.max(0, Math.min(4, Math.log2(texSize / screenDiam)));
        }
      }
    }
    device.queue.writeBuffer(this.extraBuffer, 0, this.extraScratch, 0, entityCount * 4);
  }

  /**
   * Clear `target` to the ambient light, then draw the frame's light list into
   * group `g`, shadowed by `sdf`, with the texture tiers `resources` holds now
   * (a sprite light's cookie). Optionally writes dominant light direction MRT target.
   */
  encode(
    encoder: GPUCommandEncoder,
    g: number,
    target: GPUTextureView,
    sdf: GPUTextureView,
    frame: FrameState,
    resources: ResourcePool,
    dirTarget?: GPUTextureView,
  ): void {
    if (!this.device || !this.pipeline || !this.vertexBuffer || !this.indexBuffer) return;
    const bindGroup = this.bindGroupFor(g, sdf);
    if (!bindGroup) return;
    // Rebuilt when a tier's view changed. null only while the pool has never
    // held every tier view (tests): the layer is then cleared and nothing
    // drawn, since the one pipeline's layout has group 1 for every light.
    const tiers = this.tierBinding?.current(this.device, resources) ?? null;
    const [r, gr, b, intensity] = frame.ambient ?? [0, 0, 0, 1];
    const colorAttachments: GPURenderPassColorAttachment[] = [{
      view: target,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: {
        r: srgbToLinear(r) * intensity,
        g: srgbToLinear(gr) * intensity,
        b: srgbToLinear(b) * intensity,
        a: 1,
      },
    }];
    if (dirTarget) {
      colorAttachments.push({
        view: dirTarget,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      });
    }
    const pass = encoder.beginRenderPass({ colorAttachments });
    pass.setPipeline(this.pipeline);
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setIndexBuffer(this.indexBuffer, 'uint16');
    pass.setBindGroup(0, bindGroup);
    if (tiers) pass.setBindGroup(1, tiers);
    // Instance i is the list's i-th light, firstInstance 0 (no
    // indirect-first-instance). WebGPU blends in primitive order: the list's
    // order is the blend order.
    if (tiers && this.lightCount > 0) pass.drawIndexed(6, this.lightCount, 0, 0, 0);
    pass.end();
  }

  private bindGroupFor(g: number, sdf: GPUTextureView): GPUBindGroup | null {
    if (!this.device || !this.bindGroupLayout || !this.uniformBuffer || !this.orderBuffer || !this.extraBuffer || g >= this.slices) return null;
    const cached = this.bindGroups.get(g);
    if (cached && cached.sdf === sdf) return cached.group;
    const group = this.device.createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer, offset: g * SLICE, size: LIGHT_UNIFORM_SIZE } },
        ...this.columns.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
        { binding: 2, resource: { buffer: this.orderBuffer } },
        { binding: 5, resource: sdf },
        { binding: 7, resource: { buffer: this.extraBuffer } },
      ],
    });
    this.bindGroups.set(g, { group, sdf });
    return group;
  }

  destroy(): void {
    this.uniformBuffer?.destroy();
    this.vertexBuffer?.destroy();
    this.indexBuffer?.destroy();
    this.orderBuffer?.destroy();
    this.extraBuffer?.destroy();
    this.uniformBuffer = null;
    this.uniformData = null;
    this.uniformFloatView = null;
    this.uniformUintView = null;
    this.vertexBuffer = null;
    this.indexBuffer = null;
    this.orderBuffer = null;
    this.extraBuffer = null;
    this.extraCapacity = 0;
    this.orderCapacity = 0;
    this.lightCount = 0;
    this.slices = 0;
    this.bindGroups.clear();
    this.pipeline = null;
    this.bindGroupLayout = null;
    this.columns = [];
    this.tierBinding = null;
    this.device = null;
  }
}
