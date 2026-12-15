import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SDF_SEED_FORMAT } from '../formats';
import {
  TextureTierBinding, primitiveGroup0LayoutEntries, textureTierLayoutEntries,
} from '../primitive-bindings';
import { computeSdfRect, halfResolution, widenViewProjection, type SdfRect } from '../sdf-geometry';
import { SLICE } from './light-accum-stage';

export { halfResolution };

/** The fragment entry point a primitive shader exposes to cast shadows. */
const OCCLUDER_ENTRY = 'fs_occluder';

/** CameraUniform (the prelude of every composed primitive module): viewProjection + occluderLayers + viewport size + pad. */
const CAMERA_UNIFORM_SIZE = 80;

/** Minimum capacity of the stage-private `'occluder-order'` storage buffer (entries, 4 B each; grows by powers of two). */
const MIN_OCCLUDER_ORDER_CAPACITY = 64;

const OCCLUDER_COLUMNS: ReadonlyArray<readonly [number, string]> = [
  [1, 'entity-transforms'],
  [3, 'tex-indices'],
  [4, 'render-meta'],
  [5, 'prim-params'],
];

const NO_OCCLUDERS = new Uint32Array(0);
const EMPTY_RANGES: ReadonlyArray<readonly [number, number]> = Array.from({ length: 6 }, () => [0, 0] as const);

/**
 * Rasterises the occluders of ONE SDF set into a seed texture (light layers,
 * design 2026-09-26). A stage of LightGroupsPass, not a graph node.
 *
 * It does not use a shader of its own. It runs each primitive's OWN composed
 * module (render/primitive-shaders.ts: prelude + library + wrappers) through
 * `fs_occluder`, which reuses the library's coverage: a sprite casts the
 * shadow of the texels it draws, a bezier of its curve. The pipelines set
 * `OCCLUDER_PASS = true`; the generated `vs_main` then drops every entity that
 * casts no shadow or whose mask misses the set's layers (`castsInto`, in the
 * prelude). A module with no `fs_occluder` (the uber) casts nothing and is never given here.
 *
 * Since Step 8c (`sdfOversize`), instances come from a stage-private
 * `'occluder-order'` storage buffer (built by `deriveLightGroups` against the
 * widened SDF frustum) and draw directly per occupied type via `drawIndexed`.
 * When `sdfOversize > 1`, `CameraUniform` carries the widened `viewProjection`
 * and scaled `viewportWidth`/`viewportHeight` so `line_vs` preserves pixel stroke width.
 */
export class OccluderSeedStage {
  /** Primitive type → occluder pipeline, for the types whose shader has `fs_occluder`. */
  private readonly pipelines = new Map<number, GPURenderPipeline>();
  private layout0: GPUBindGroupLayout | null = null;
  private tierBinding: TextureTierBinding | null = null;
  private columns: Array<readonly [number, GPUBuffer]> = [];
  private orderBuffer: GPUBuffer | null = null;
  private orderCapacity = 0;
  private ranges: ReadonlyArray<readonly [number, number]> = EMPTY_RANGES;
  private cameraBuffer: GPUBuffer | null = null;
  private cameraData: ArrayBuffer | null = null;
  private cameraFloatView: Float32Array | null = null;
  private cameraUintView: Uint32Array | null = null;
  private slices = 0;
  private readonly bindGroups = new Map<number, GPUBindGroup>();
  private vertexBuffer: GPUBuffer | null = null;
  private indexBuffer: GPUBuffer | null = null;
  private device: GPUDevice | null = null;

  /**
   * @param shaderSources primitive type → composed WGSL module, the same map
   *   ForwardPass uses (`ForwardPass.SHADER_SOURCES`, recomposed in place on a
   *   hot-reload), read at `setup()`.
   */
  constructor(private readonly shaderSources: Record<number, string>) {}

  setup(device: GPUDevice, resources: ResourcePool): void {
    this.device = device;

    const vertices = new Float32Array([-0.5, -0.5, 0.0, 0.5, -0.5, 0.0, 0.5, 0.5, 0.0, -0.5, 0.5, 0.0]);
    this.vertexBuffer = device.createBuffer({ size: vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.vertexBuffer, 0, vertices);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    this.indexBuffer = device.createBuffer({ size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.indexBuffer, 0, indices);

    this.columns = OCCLUDER_COLUMNS.map(([binding, name]) => {
      const buffer = resources.getBuffer(name);
      if (!buffer) throw new Error(`OccluderSeedStage.setup: missing '${name}' in ResourcePool`);
      return [binding, buffer] as const;
    });
    this.orderCapacity = MIN_OCCLUDER_ORDER_CAPACITY;
    this.orderBuffer = device.createBuffer({
      size: this.orderCapacity * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'occluder-order',
    });

    this.layout0 = device.createBindGroupLayout({ entries: primitiveGroup0LayoutEntries() });
    const layout1 = device.createBindGroupLayout({ entries: textureTierLayoutEntries() });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout0, layout1] });

    for (const [type, code] of Object.entries(this.shaderSources)) {
      if (!code.includes(`fn ${OCCLUDER_ENTRY}`)) continue;
      const module = device.createShaderModule({ code });
      this.pipelines.set(Number(type), device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: {
          module,
          entryPoint: 'vs_main',
          constants: { OCCLUDER_PASS: 1 },
          buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
        },
        fragment: { module, entryPoint: OCCLUDER_ENTRY, targets: [{ format: SDF_SEED_FORMAT }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      }));
    }
    this.tierBinding = new TextureTierBinding(layout1);
  }

  /** Write camera slices (widened for SDF oversize) and upload `occluderOrder`. */
  prepare(
    device: GPUDevice,
    frame: FrameState,
    sets: ReadonlyArray<{ occluderLayers: number }>,
    occluderOrder: Uint32Array<ArrayBuffer> = NO_OCCLUDERS,
    occluderRanges: ReadonlyArray<readonly [number, number]> = EMPTY_RANGES,
    sdfRect?: SdfRect,
  ): void {
    if (!this.layout0) return;
    const rect = sdfRect ?? computeSdfRect(
      frame.canvasWidth,
      frame.canvasHeight,
      frame.sdfOversize ?? 1,
      frame.maxTextureDimension2D,
      frame.bufferScale,
    );
    const count = Math.max(1, sets.length);
    if (!this.cameraBuffer || !this.cameraData || !this.cameraFloatView || !this.cameraUintView || count > this.slices) {
      this.cameraBuffer?.destroy();
      this.cameraBuffer = device.createBuffer({ size: count * SLICE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.cameraData = new ArrayBuffer(count * SLICE);
      this.cameraFloatView = new Float32Array(this.cameraData);
      this.cameraUintView = new Uint32Array(this.cameraData);
      this.slices = count;
      this.bindGroups.clear();
    }
    const sdfVP = widenViewProjection(frame.cameraViewProjection, rect.scaleX, rect.scaleY);
    const scaledW = frame.canvasWidth * rect.scaleX;
    const scaledH = frame.canvasHeight * rect.scaleY;
    const floats = this.cameraFloatView;
    const uints = this.cameraUintView;
    const stride = SLICE / 4;
    for (let s = 0; s < count; s++) {
      const base = s * stride;
      floats.set(sdfVP, base);
      uints[base + 16] = sets[s]?.occluderLayers ?? 0;
      floats[base + 17] = scaledW;
      floats[base + 18] = scaledH;
    }
    device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData, 0, count * SLICE);

    this.ranges = occluderRanges;
    if (!this.orderBuffer || occluderOrder.length > this.orderCapacity) {
      let capacity = Math.max(this.orderCapacity, MIN_OCCLUDER_ORDER_CAPACITY);
      while (capacity < occluderOrder.length) capacity *= 2;
      this.orderBuffer?.destroy();
      this.orderBuffer = device.createBuffer({
        size: capacity * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        label: 'occluder-order',
      });
      this.orderCapacity = capacity;
      this.bindGroups.clear();
    }
    if (occluderOrder.length > 0) {
      device.queue.writeBuffer(this.orderBuffer, 0, occluderOrder);
    }
  }

  /** Clear `target` to "no occluder", then rasterise the occluders of set `s` into it. */
  encode(encoder: GPUCommandEncoder, s: number, target: GPUTextureView, resources: ResourcePool): void {
    if (!this.device || !this.vertexBuffer || !this.indexBuffer || !this.orderBuffer) return;
    const group0 = this.bindGroupFor(s);
    const group1 = this.tierBinding?.current(this.device, resources);
    if (!group0 || !group1) return;

    // Cleared even when no primitive can occlude: a reader must see "no
    // occluders", not whatever the texture held for the previous set.
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    });
    for (const [type, pipeline] of this.pipelines) {
      const range = this.ranges[type];
      if (!range || range[1] === 0) continue;
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, this.vertexBuffer);
      pass.setIndexBuffer(this.indexBuffer, 'uint16');
      pass.setBindGroup(0, group0);
      pass.setBindGroup(1, group1);
      pass.drawIndexed(6, range[1], 0, 0, range[0]);
    }
    pass.end();
  }

  private bindGroupFor(s: number): GPUBindGroup | null {
    if (!this.device || !this.layout0 || !this.cameraBuffer || !this.orderBuffer || s >= this.slices) return null;
    const cached = this.bindGroups.get(s);
    if (cached) return cached;
    const group = this.device.createBindGroup({
      layout: this.layout0,
      entries: [
        { binding: 0, resource: { buffer: this.cameraBuffer, offset: s * SLICE, size: CAMERA_UNIFORM_SIZE } },
        ...this.columns.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
        { binding: 2, resource: { buffer: this.orderBuffer } },
      ],
    });
    this.bindGroups.set(s, group);
    return group;
  }

  destroy(): void {
    this.vertexBuffer?.destroy();
    this.indexBuffer?.destroy();
    this.cameraBuffer?.destroy();
    this.orderBuffer?.destroy();
    this.vertexBuffer = null;
    this.indexBuffer = null;
    this.cameraBuffer = null;
    this.cameraData = null;
    this.cameraFloatView = null;
    this.cameraUintView = null;
    this.orderBuffer = null;
    this.orderCapacity = 0;
    this.ranges = EMPTY_RANGES;
    this.slices = 0;
    this.bindGroups.clear();
    this.pipelines.clear();
    this.layout0 = null;
    this.tierBinding = null;
    this.columns = [];
    this.device = null;
  }
}
