import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { TOTAL_DRAW_BUCKETS } from './cull-pass';
import {
  CAP, DIAG_WORDS, DISPATCH_OFFSET_BYTES, HEADER_BYTES, HEADER_WORDS, H_DISPATCH, H_DRAW, H_LIMIT,
  H_STAMP, PASSES, PASS_PARAMS_STRIDE, STAMP_SENTINEL, TILES_OFFSET, WORKGROUP_SIZE, sortHistWords,
} from './transparent-sort-constants';

/** GatherParams, and each PassParams slice: 4 × u32. */
const PARAMS_BYTES = 16;
const INDIRECT_ARGS_BYTES = TOTAL_DRAW_BUCKETS * 5 * 4;
/** DrawIndexedIndirect.indexCount of the unit quad. */
const QUAD_INDEX_COUNT = 6;

type SortStage = 'upsweep' | 'scan' | 'scatter';
const SORT_STAGES: readonly SortStage[] = ['upsweep', 'scan', 'scatter'];

/**
 * The staging buffers of one `engine.debug.readTransparentSort()` request
 * (`TransparentSortProbe`, dev builds only): MAP_READ | COPY_DST, owned by the
 * request and never by the pass, so a pass destroyed while a map is pending
 * cannot break it.
 */
export interface SortReadbackTarget {
  /** The frame it was served in (`FrameState.frameStamp`); header word 11 must say the same. */
  stamp: number;
  /** sort-keys-a after the gather: lo at [0, cap), hi at [cap, 2·cap). */
  gatherKeys: GPUBuffer;
  /** sort-vals-a after the gather: the gathered slots. */
  gatherVals: GPUBuffer;
  /** transparent-args after the sort. */
  header: GPUBuffer;
  /** sort-hist words [0, TILES_OFFSET): diag, then digitBase (7 × 256). */
  hist: GPUBuffer;
  /** transparent-order: the sorted slots. */
  order: GPUBuffer;
}

/** What the pass needs of `TransparentSortProbe`: the head request, taken only in a frame the sort runs. */
export interface SortReadbackTaker {
  take(stamp: number): SortReadbackTarget | null;
}

export interface SortReadbackByteSizes {
  readonly gatherKeys: number;
  readonly gatherVals: number;
  readonly header: number;
  readonly hist: number;
  readonly order: number;
}

/** Compute staging readback byte sizes for a given sort capacity `cap`. */
export function sortReadbackBytes(cap: number): SortReadbackByteSizes {
  const col = cap * 4;
  return {
    gatherKeys: 2 * col,
    gatherVals: col,
    header: HEADER_BYTES,
    hist: TILES_OFFSET * 4,
    order: col,
  };
}

/** Bytes copied into each full-capacity {@link SortReadbackTarget} buffer. */
export const SORT_READBACK_BYTES = sortReadbackBytes(CAP);

/** B: how many transparents the gather may collect this frame (0 = skip the sort). */
function sortBound(frame: FrameState, cap: number): number {
  const bound = Math.min(frame.transparentCount, cap);
  return bound > 0 ? Math.floor(bound) : 0;
}

/**
 * Back-to-front order of the transparent primitives (Phase 5b, design
 * 2026-09-27 §5). All on the GPU: a gather of CullPass's transparent buckets
 * 12..23, then a stable 7-pass LSD radix sort on (z key, external id).
 *
 *   gather           ceil(B / 256) workgroups, B = min(transparentCount, cap)
 *   7 × upsweep      indirect: ceil(n / 1024) tiles (transparent-args at 20 B)
 *       scan         1 workgroup
 *       scatter      indirect, like upsweep
 *
 * Allocates its heavy internal sort buffers (`sort-keys-a`, `sort-keys-b`,
 * `sort-vals-a`, `sort-hist`) lazily on the first frame where `transparentCount > 0`
 * (P6b) and sizes them dynamically to `cap` (`config.maxEntities`).
 */
export class TransparentSortPass implements RenderPass {
  readonly name = 'transparent-sort';
  readonly reads = ['indirect-args', 'visible-indices', 'entity-bounds', 'entity-ids'];
  readonly writes = ['transparent-order', 'transparent-args'];
  readonly optional = true;

  /** `transparent-gather.wgsl` (`gather_main`). Set before setup(): renderer.ts, from the `?raw` import. */
  static GATHER_SOURCE = '';
  /** `transparent-sort.wgsl` (`upsweep_main`, `scan_main`, `scatter_main`). */
  static SORT_SOURCE = '';

  readonly cap: number;
  private readonly columnBytes: number;
  private readonly keysBytes: number;
  private readonly histBytes: number;
  private readonly visibleIndicesBytes: number;
  private readonly boundsBytes: number;
  private readonly readbackSizes: SortReadbackByteSizes;

  private resources: ResourcePool | null = null;
  private gatherLayout: GPUBindGroupLayout | null = null;
  private sortLayout: GPUBindGroupLayout | null = null;
  private gatherPipeline: GPUComputePipeline | null = null;
  private stagePipelines: Record<SortStage, GPUComputePipeline> | null = null;
  private gatherBindGroup: GPUBindGroup | null = null;
  /** Bind group p: PassParams slice p, A → B for even p, B → A for odd p. */
  private passBindGroups: GPUBindGroup[] = [];
  private keysA: GPUBuffer | null = null;
  private keysB: GPUBuffer | null = null;
  private valsA: GPUBuffer | null = null;
  private hist: GPUBuffer | null = null;
  private gatherParams: GPUBuffer | null = null;
  private passParams: GPUBuffer | null = null;
  /** Pool buffers owned by the renderer: never destroyed here. */
  private args: GPUBuffer | null = null;
  private order: GPUBuffer | null = null;
  private cachedIndirectArgs: GPUBuffer | null = null;
  private cachedVisibleIndices: GPUBuffer | null = null;
  private cachedBounds: GPUBuffer | null = null;
  private cachedEntityIds: GPUBuffer | null = null;
  private cachedArgs: GPUBuffer | null = null;
  private readonly gatherData = new Uint32Array(PARAMS_BYTES / 4);
  private readonly headerData = new Uint32Array(HEADER_WORDS);
  private readonly diagZeros = new Uint32Array(DIAG_WORDS);
  /**
   * Set in setup() from `__DEV__`, like the COPY_SRC of the buffers the
   * readback copies from: a production build never takes a request, so it can
   * never encode a copy out of a buffer that lacks COPY_SRC.
   */
  private readbackEnabled = false;

  /**
   * @param probe the readback requests of `engine.debug.readTransparentSort()`
   *   (dev builds, the live graph's pass only). A pass built without one, like
   *   the hot-reload probe's, never takes a request.
   * @param cap maximum GPU entity capacity (`config.maxEntities`, clamped to [1, CAP]).
   */
  constructor(private readonly probe: SortReadbackTaker | null = null, cap: number = CAP) {
    this.cap = Math.max(1, Math.min(CAP, Math.floor(Number.isFinite(cap) ? cap : CAP)));
    this.columnBytes = this.cap * 4;
    this.keysBytes = 2 * this.columnBytes;
    this.histBytes = sortHistWords(this.cap) * 4;
    this.visibleIndicesBytes = TOTAL_DRAW_BUCKETS * this.cap * 4;
    this.boundsBytes = this.cap * 4 * 4;
    this.readbackSizes = sortReadbackBytes(this.cap);
  }

  /** Total GPU bytes currently allocated by this pass (grows when sort resources materialize lazily). */
  get gpuBufferBytes(): number {
    return (this.gatherParams?.size ?? 0)
      + (this.passParams?.size ?? 0)
      + (this.keysA?.size ?? 0)
      + (this.keysB?.size ?? 0)
      + (this.valsA?.size ?? 0)
      + (this.hist?.size ?? 0);
  }

  setup(device: GPUDevice, resources: ResourcePool): void {
    if (!TransparentSortPass.GATHER_SOURCE || !TransparentSortPass.SORT_SOURCE) {
      throw new Error('TransparentSortPass.GATHER_SOURCE and SORT_SOURCE must be set before calling setup()');
    }
    const pooled = (name: string): GPUBuffer => {
      const buffer = resources.getBuffer(name);
      if (!buffer) throw new Error(`TransparentSortPass.setup: missing '${name}' in ResourcePool`);
      return buffer;
    };
    pooled('indirect-args');
    pooled('visible-indices');
    pooled('entity-bounds');
    pooled('entity-ids');
    const args = pooled('transparent-args');
    pooled('transparent-order');

    const dev = typeof __DEV__ !== 'undefined' && __DEV__;
    this.readbackEnabled = dev;
    this.resources = resources;
    this.args = args;

    const gatherParams = device.createBuffer({
      label: 'sort-gather-params', size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const passParams = device.createBuffer({
      label: 'sort-pass-params', size: PASSES * PASS_PARAMS_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.gatherParams = gatherParams;
    this.passParams = passParams;

    // The 7 PassParams slices, {passIndex, cap, 0, 0} each at 256·p, written once.
    const slices = new Uint32Array((PASSES * PASS_PARAMS_STRIDE) / 4);
    for (let p = 0; p < PASSES; p++) {
      const base = (p * PASS_PARAMS_STRIDE) / 4;
      slices[base] = p;
      slices[base + 1] = this.cap;
    }
    device.queue.writeBuffer(passParams, 0, slices);

    const entry = (binding: number, type: GPUBufferBindingType, minBindingSize: number): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type, minBindingSize } });
    const gatherLayout = device.createBindGroupLayout({
      label: 'transparent-gather',
      entries: [
        entry(0, 'uniform', PARAMS_BYTES),                      // GatherParams
        entry(1, 'read-only-storage', INDIRECT_ARGS_BYTES),     // indirect-args
        entry(2, 'read-only-storage', this.visibleIndicesBytes), // visible-indices
        entry(3, 'read-only-storage', this.boundsBytes),        // entity-bounds, read as vec4<u32>
        entry(4, 'read-only-storage', this.columnBytes),        // entity-ids
        entry(5, 'storage', this.keysBytes),                    // sort-keys-a
        entry(6, 'storage', this.columnBytes),                  // sort-vals-a
        entry(7, 'storage', HEADER_BYTES),                      // transparent-args
      ],
    });
    const sortLayout = device.createBindGroupLayout({
      label: 'transparent-sort',
      entries: [
        entry(0, 'uniform', PARAMS_BYTES),                      // PassParams, slice p
        entry(1, 'read-only-storage', this.keysBytes),          // keys in
        entry(2, 'read-only-storage', this.columnBytes),        // values in
        entry(3, 'storage', this.keysBytes),                    // keys out
        entry(4, 'storage', this.columnBytes),                  // values out
        entry(5, 'read-only-storage', HEADER_BYTES),            // transparent-args: n, uniform
        entry(6, 'storage', this.histBytes),                    // sort-hist
      ],
    });
    this.gatherLayout = gatherLayout;
    this.sortLayout = sortLayout;

    const gatherModule = device.createShaderModule({ label: 'transparent-gather', code: TransparentSortPass.GATHER_SOURCE });
    const sortModule = device.createShaderModule({ label: 'transparent-sort', code: TransparentSortPass.SORT_SOURCE });
    this.gatherPipeline = device.createComputePipeline({
      label: 'transparent-sort/gather',
      layout: device.createPipelineLayout({ bindGroupLayouts: [gatherLayout] }),
      compute: { module: gatherModule, entryPoint: 'gather_main' },
    });
    const sortPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [sortLayout] });
    const stage = (entryPoint: string): GPUComputePipeline => device.createComputePipeline({
      label: `transparent-sort/${entryPoint}`,
      layout: sortPipelineLayout,
      compute: { module: sortModule, entryPoint },
    });
    this.stagePipelines = { upsweep: stage('upsweep_main'), scan: stage('scan_main'), scatter: stage('scatter_main') };
  }

  private ensureSortResources(device: GPUDevice, resources: ResourcePool): boolean {
    if (!this.gatherLayout || !this.sortLayout || !this.gatherParams || !this.passParams) return false;
    const indirectArgs = resources.getBuffer('indirect-args');
    const visibleIndices = resources.getBuffer('visible-indices');
    const bounds = resources.getBuffer('entity-bounds');
    const entityIds = resources.getBuffer('entity-ids');
    const args = resources.getBuffer('transparent-args');
    const order = resources.getBuffer('transparent-order');
    if (!indirectArgs || !visibleIndices || !bounds || !entityIds || !args || !order) return false;
    if (order.size < this.columnBytes) return false;

    const readback = this.readbackEnabled ? GPUBufferUsage.COPY_SRC : 0;
    if (!this.keysA) {
      this.keysA = device.createBuffer({ label: 'sort-keys-a', size: this.keysBytes, usage: GPUBufferUsage.STORAGE | readback });
      this.keysB = device.createBuffer({ label: 'sort-keys-b', size: this.keysBytes, usage: GPUBufferUsage.STORAGE | readback });
      this.valsA = device.createBuffer({ label: 'sort-vals-a', size: this.columnBytes, usage: GPUBufferUsage.STORAGE | readback });
      this.hist = device.createBuffer({
        label: 'sort-hist', size: this.histBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | readback,
      });
    }

    const keysA = this.keysA!;
    const keysB = this.keysB!;
    const valsA = this.valsA!;
    const hist = this.hist!;

    if (
      !this.gatherBindGroup
      || this.cachedIndirectArgs !== indirectArgs
      || this.cachedVisibleIndices !== visibleIndices
      || this.cachedBounds !== bounds
      || this.cachedEntityIds !== entityIds
      || this.cachedArgs !== args
    ) {
      this.gatherBindGroup = device.createBindGroup({
        label: 'transparent-gather',
        layout: this.gatherLayout,
        entries: [
          { binding: 0, resource: { buffer: this.gatherParams } },
          { binding: 1, resource: { buffer: indirectArgs } },
          { binding: 2, resource: { buffer: visibleIndices } },
          { binding: 3, resource: { buffer: bounds } },
          { binding: 4, resource: { buffer: entityIds } },
          { binding: 5, resource: { buffer: keysA } },
          { binding: 6, resource: { buffer: valsA } },
          { binding: 7, resource: { buffer: args } },
        ],
      });
      this.cachedIndirectArgs = indirectArgs;
      this.cachedVisibleIndices = visibleIndices;
      this.cachedBounds = bounds;
      this.cachedEntityIds = entityIds;
    }

    if (this.passBindGroups.length !== PASSES || this.order !== order || this.cachedArgs !== args) {
      this.passBindGroups = Array.from({ length: PASSES }, (_, p) => {
        const even = p % 2 === 0;
        return device.createBindGroup({
          label: `transparent-sort-${p}`,
          layout: this.sortLayout!,
          entries: [
            { binding: 0, resource: { buffer: this.passParams!, offset: p * PASS_PARAMS_STRIDE, size: PARAMS_BYTES } },
            { binding: 1, resource: { buffer: even ? keysA : keysB } },
            { binding: 2, resource: { buffer: even ? valsA : order } },
            { binding: 3, resource: { buffer: even ? keysB : keysA } },
            { binding: 4, resource: { buffer: even ? order : valsA } },
            { binding: 5, resource: { buffer: args } },
            { binding: 6, resource: { buffer: hist } },
          ],
        });
      });
      this.order = order;
    }

    this.cachedArgs = args;
    this.args = args;
    return true;
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.gatherParams || !this.args) return;
    const bound = sortBound(frame, this.cap);
    // Always reset the header so 0 transparent instances stay safe without dispatch.
    const h = this.headerData;
    h.fill(0);
    h[H_DRAW] = QUAD_INDEX_COUNT;
    h[H_DISPATCH + 1] = 1;
    h[H_DISPATCH + 2] = 1;
    h[H_LIMIT] = bound;
    h[H_STAMP] = STAMP_SENTINEL;
    device.queue.writeBuffer(this.args, 0, h);

    if (bound === 0) return;
    if (!this.resources || !this.ensureSortResources(device, this.resources) || !this.hist) return;

    this.gatherData[0] = bound;
    this.gatherData[1] = frame.frameStamp;
    this.gatherData[2] = this.cap;
    this.gatherData[3] = 0;
    device.queue.writeBuffer(this.gatherParams, 0, this.gatherData);
    device.queue.writeBuffer(this.hist, 0, this.diagZeros);
  }

  execute(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    _resources: ResourcePool,
    stage?: (name: string) => void,
  ): void {
    const bound = sortBound(frame, this.cap);
    if (bound === 0 || !this.ready) return;
    // Only in a frame the sort runs: a request left in the queue waits for one.
    // Only in a dev build: elsewhere the sources of the copies lack COPY_SRC.
    const target = this.readbackEnabled ? this.probe?.take(frame.frameStamp) ?? null : null;

    if (stage) {
      stage('gather');
      const gather = encoder.beginComputePass({ label: 'transparent-sort/gather' });
      this.encodeGather(gather, bound);
      gather.end();
      if (target) this.copyGathered(encoder, target);
      for (let p = 0; p < PASSES; p++) {
        for (const s of SORT_STAGES) {
          stage(s);
          const pass = encoder.beginComputePass({ label: `transparent-sort/${s}` });
          this.encodeStage(pass, s, p);
          pass.end();
        }
      }
    } else {
      let pass = encoder.beginComputePass({ label: 'transparent-sort' });
      this.encodeGather(pass, bound);
      if (target) {
        // Pass 1 overwrites sort-keys-a / sort-vals-a: copy the gather's output first.
        pass.end();
        this.copyGathered(encoder, target);
        pass = encoder.beginComputePass({ label: 'transparent-sort' });
      }
      for (let p = 0; p < PASSES; p++) {
        for (const s of SORT_STAGES) this.encodeStage(pass, s, p);
      }
      pass.end();
    }
    if (target) this.copyResults(encoder, target);
  }

  resize(_width: number, _height: number): void {
    // Fixed-size buffers: nothing follows the canvas.
  }

  destroy(): void {
    this.keysA?.destroy();
    this.keysB?.destroy();
    this.valsA?.destroy();
    this.hist?.destroy();
    this.gatherParams?.destroy();
    this.passParams?.destroy();
    this.keysA = null;
    this.keysB = null;
    this.valsA = null;
    this.hist = null;
    this.gatherParams = null;
    this.passParams = null;
    this.args = null;   // the renderer's pool buffer: not ours to destroy
    this.order = null;  // likewise
    this.cachedIndirectArgs = null;
    this.cachedVisibleIndices = null;
    this.cachedBounds = null;
    this.cachedEntityIds = null;
    this.cachedArgs = null;
    this.resources = null;
    this.gatherLayout = null;
    this.sortLayout = null;
    this.gatherPipeline = null;
    this.stagePipelines = null;
    this.gatherBindGroup = null;
    this.passBindGroups = [];
  }

  private get ready(): boolean {
    return this.gatherPipeline !== null && this.stagePipelines !== null && this.gatherBindGroup !== null
      && this.passBindGroups.length === PASSES && this.args !== null;
  }

  private encodeGather(pass: GPUComputePassEncoder, bound: number): void {
    pass.setPipeline(this.gatherPipeline!);
    pass.setBindGroup(0, this.gatherBindGroup!);
    pass.dispatchWorkgroups(Math.ceil(bound / WORKGROUP_SIZE));
  }

  private encodeStage(pass: GPUComputePassEncoder, stage: SortStage, p: number): void {
    pass.setPipeline(this.stagePipelines![stage]);
    pass.setBindGroup(0, this.passBindGroups[p]);
    if (stage === 'scan') pass.dispatchWorkgroups(1);
    else pass.dispatchWorkgroupsIndirect(this.args!, DISPATCH_OFFSET_BYTES);
  }

  private copyGathered(encoder: GPUCommandEncoder, target: SortReadbackTarget): void {
    encoder.copyBufferToBuffer(this.keysA!, 0, target.gatherKeys, 0, this.readbackSizes.gatherKeys);
    encoder.copyBufferToBuffer(this.valsA!, 0, target.gatherVals, 0, this.readbackSizes.gatherVals);
  }

  private copyResults(encoder: GPUCommandEncoder, target: SortReadbackTarget): void {
    encoder.copyBufferToBuffer(this.args!, 0, target.header, 0, this.readbackSizes.header);
    encoder.copyBufferToBuffer(this.hist!, 0, target.hist, 0, this.readbackSizes.hist);
    encoder.copyBufferToBuffer(this.order!, 0, target.order, 0, this.readbackSizes.order);
  }
}
