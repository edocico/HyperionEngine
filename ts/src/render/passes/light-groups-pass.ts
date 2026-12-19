import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import type { LightGroups } from '../light-groups';
import { SCENE_HDR_FORMAT, SDF_FORMAT, SDF_SEED_FORMAT } from '../formats';
import { computeSdfRect, DEFAULT_MAX_TEXTURE_DIM, type SdfRect } from '../sdf-geometry';
import { OccluderSeedStage } from './occluder-seed-stage';
import { SdfChainStage } from './sdf-chain-stage';
import { LightAccumStage } from './light-accum-stage';

/**
 * The lit backend's frame when nothing supplied `FrameState.lightGroups`: one
 * group of every layer, one set of every caster, and NO light: the light list
 * is born in deriveLightGroups' scan (round step 7). The renderer gives every
 * frame of a lit graph its groups, so only tests come here.
 */
const EVERYTHING: LightGroups = {
  groups: [{ layers: 0xffff, sdfSet: 0 }],
  sdfSets: [{ occluderLayers: 0xffff }],
  layerToGroup: [0, 0],
  multiBitReceiver: false,
  shadowedGlobalLight: false,
  untexturedSpriteLight: false,
  lightMasks: [],
  occluderMasks: [],
  lightOrder: new Uint32Array(0),
  lightIds: new Uint32Array(0),
  occluderOrder: new Uint32Array(0),
  occluderRanges: Array.from({ length: 6 }, () => [0, 0] as const),
};

/**
 * The lit backend in one graph node (Phase 17; light layers, design
 * 2026-09-26). Writes `light-buffer`: a half-resolution rgba16float 2d-array
 * with one layer per light group, which ForwardPass samples at the receiver's
 * group.
 *
 * Each frame runs SET-MAJOR, over the groups `deriveLightGroups` made:
 *
 *     for each SDF set s:  seed its occluders → flood the SDF → accumulate
 *                          every group of s into its own layer
 *     then:                the groups no shadowed light reaches, against a
 *                          1×1 "no occluder" SDF
 *
 * One seed texture and one ping-pong pair serve every set, so the SDF memory is
 * constant whatever the number of sets (there is no cap on them). The chain
 * length follows the target size every frame, and the group and set counts can
 * change every frame: neither needs a new graph. The light buffer grows with
 * the group count; it shrinks only when a resize recreates it, at that frame's
 * count.
 *
 * The three stages are OccluderSeedStage, SdfChainStage and LightAccumStage.
 * While the GPU profiler measures, it names each stage just before it runs
 * (`stage`), so their times stay visible as `light-groups/seed|sdf|accum`.
 */
export class LightGroupsPass implements RenderPass {
  readonly name = 'light-groups';
  readonly reads = ['entity-transforms', 'render-meta', 'tex-indices', 'prim-params'];
  readonly writes = ['light-buffer'];
  readonly optional = true;

  private readonly seed: OccluderSeedStage;
  private readonly chain: SdfChainStage;
  private readonly accum: LightAccumStage;

  private seedTex: GPUTexture | null = null;
  private sdfA: GPUTexture | null = null;
  private sdfB: GPUTexture | null = null;
  private seedView: GPUTextureView | null = null;
  private aView: GPUTextureView | null = null;
  private bView: GPUTextureView | null = null;
  private lightBuffer: GPUTexture | null = null;
  private layerViews: GPUTextureView[] = [];
  private dirLayerViews: GPUTextureView[] = [];
  private noOccluder: GPUTexture | null = null;
  private noOccluderView: GPUTextureView | null = null;
  private bufWidth = 0;
  private bufHeight = 0;
  private sdfWidth = 0;
  private sdfHeight = 0;
  private layers = 0;
  private device: GPUDevice | null = null;

  /** @param shaderSources the primitive shaders (`ShaderRegistry.primitiveSources`), for the occluder pipelines. */
  constructor(
    shaderSources: Record<number, string>,
    stageShaders?: { sdfSource?: string; accumSource?: string },
  ) {
    this.seed = new OccluderSeedStage(shaderSources);
    this.chain = new SdfChainStage(stageShaders?.sdfSource ?? '');
    this.accum = new LightAccumStage(stageShaders?.accumSource ?? '');
  }

  setup(device: GPUDevice, resources: ResourcePool): void {
    this.device = device;
    this.seed.setup(device, resources);
    this.chain.setup(device, resources);
    this.accum.setup(device, resources);
    // New textures are zero-initialised: 0u means (valid = 0, inside = 0), "no occluder anywhere".
    this.noOccluder = device.createTexture({
      size: { width: 1, height: 1 },
      format: SDF_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING,
      label: 'light-no-occluder',
    });
    this.noOccluderView = this.noOccluder.createView();
  }

  private sdfRectFor(frame: FrameState): SdfRect {
    const lodScale = Math.min(1, Math.max(0.25, frame.sdfLodScale ?? 1));
    const baseScale = (frame.bufferScale ?? 0.5) * lodScale;
    return computeSdfRect(
      frame.canvasWidth,
      frame.canvasHeight,
      frame.sdfOversize ?? 1,
      frame.maxTextureDimension2D ?? this.device?.limits?.maxTextureDimension2D ?? DEFAULT_MAX_TEXTURE_DIM,
      frame.sdfLodScale !== undefined ? baseScale : frame.bufferScale,
    );
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    const lg = frame.lightGroups ?? EVERYTHING;
    const rect = this.sdfRectFor(frame);
    this.seed.prepare(device, frame, lg.sdfSets, lg.occluderOrder, lg.occluderRanges, rect);
    this.chain.prepare(device, rect.sdfWidth, rect.sdfHeight);
    this.accum.prepare(device, frame, lg.groups, lg.lightOrder, rect);
  }

  execute(encoder: GPUCommandEncoder, frame: FrameState, resources: ResourcePool, stage?: (name: string) => void): void {
    const lg = frame.lightGroups ?? EVERYTHING;
    this.ensureTargets(frame, resources, lg.groups.length);
    if (!this.seedView || !this.aView || !this.bView || !this.noOccluderView) return;

    let primarySdf: GPUTextureView | null = null;
    for (let s = 0; s < lg.sdfSets.length; s++) {
      stage?.('seed');
      this.seed.encode(encoder, s, this.seedView, resources);
      stage?.('sdf');
      const sdf = this.chain.encode(encoder, this.seedView, this.aView, this.bView);
      primarySdf = sdf;
      stage?.('accum');
      // Before the next set's seed overwrites the shared textures.
      lg.groups.forEach((group, g) => {
        if (group.sdfSet === s) {
          this.accum.encode(encoder, g, this.layerViews[g], sdf, frame, resources, this.dirLayerViews[g]);
        }
      });
    }
    if (lg.groups.some((group) => group.sdfSet < 0)) {
      stage?.('accum');
      lg.groups.forEach((group, g) => {
        if (group.sdfSet < 0) {
          this.accum.encode(encoder, g, this.layerViews[g], this.noOccluderView!, frame, resources, this.dirLayerViews[g]);
        }
      });
    }
    resources.setTextureView('light-sdf-primary', primarySdf ?? this.noOccluderView);
    if (this.layerViews[0]) {
      resources.setTextureView('light-buffer-layer-0', this.layerViews[0]);
    }
  }

  /** Light buffer at `halfResolution` (with at least `groups` layers); SDF targets at padded `[sdfWidth, sdfHeight]`. */
  private ensureTargets(frame: FrameState, resources: ResourcePool, groups: number): void {
    if (!this.device) return;
    const { bufWidth, bufHeight, sdfWidth, sdfHeight } = this.sdfRectFor(frame);
    const sdfResized = sdfWidth !== this.sdfWidth || sdfHeight !== this.sdfHeight;
    if (sdfResized || !this.seedTex) {
      for (const t of [this.seedTex, this.sdfA, this.sdfB]) t?.destroy();
      const make = (label: string, format: GPUTextureFormat) => this.device!.createTexture({
        size: { width: sdfWidth, height: sdfHeight },
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label,
      });
      this.seedTex = make('light-seed', SDF_SEED_FORMAT);
      this.sdfA = make('light-sdf-a', SDF_FORMAT);
      this.sdfB = make('light-sdf-b', SDF_FORMAT);
      this.seedView = this.seedTex.createView();
      this.aView = this.sdfA.createView();
      this.bView = this.sdfB.createView();
    }
    const bufResized = bufWidth !== this.bufWidth || bufHeight !== this.bufHeight;
    const layers = Math.max(1, groups);
    if (bufResized || !this.lightBuffer || layers > this.layers) {
      this.lightBuffer?.destroy();
      const count = Math.max(layers, bufResized ? 0 : this.layers);
      // C5.3: 2 * count layers — [0..count-1] diffuse irradiance, [count..2*count-1] dominant light direction MRT.
      this.lightBuffer = this.device.createTexture({
        size: { width: bufWidth, height: bufHeight, depthOrArrayLayers: count * 2 },
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        textureBindingViewDimension: '2d-array',
        label: 'light-buffer',
      });
      this.layerViews = Array.from({ length: count }, (_, g) =>
        this.lightBuffer!.createView({ dimension: '2d', baseArrayLayer: g, arrayLayerCount: 1 }));
      this.dirLayerViews = Array.from({ length: count }, (_, g) =>
        this.lightBuffer!.createView({ dimension: '2d', baseArrayLayer: count + g, arrayLayerCount: 1 }));
      resources.setTextureView('light-buffer', this.lightBuffer.createView({ dimension: '2d-array' }));
      this.layers = count;
    }
    this.bufWidth = bufWidth;
    this.bufHeight = bufHeight;
    this.sdfWidth = sdfWidth;
    this.sdfHeight = sdfHeight;
  }

  resize(_width: number, _height: number): void {
    // The targets follow the canvas size seen in execute().
  }

  destroy(): void {
    this.seed.destroy();
    this.chain.destroy();
    this.accum.destroy();
    for (const t of [this.seedTex, this.sdfA, this.sdfB, this.lightBuffer, this.noOccluder]) t?.destroy();
    this.seedTex = this.sdfA = this.sdfB = this.lightBuffer = this.noOccluder = null;
    this.seedView = this.aView = this.bView = this.noOccluderView = null;
    this.layerViews = [];
    this.dirLayerViews = [];
    this.bufWidth = this.bufHeight = this.sdfWidth = this.sdfHeight = this.layers = 0;
    this.device = null;
  }
}
