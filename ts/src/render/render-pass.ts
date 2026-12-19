export interface FrameState {
  entityCount: number;
  transforms: Float32Array;    // 16 f32/entity
  bounds: Float32Array;        // 4 f32/entity
  renderMeta: Uint32Array;     // 2 u32/entity
  texIndices: Uint32Array;     // 1 u32/entity
  /**
   * The used layers of the eight texture arrays, primary tiers 0-3 then
   * overflow 0-3 (`textureLayerCounts`, round step 8): `deriveLightGroups`
   * counts a sprite light whose cookie names a layer at or past its array's
   * count as untextured. Absent: layer 0 alone is.
   */
  textureLayersUsed?: ArrayLike<number>;
  primParams: Float32Array;    // 8 f32/entity
  /**
   * Slot -> external id (`GPURenderState.entityIds`): the tie-break of the
   * light list (`deriveLightGroups`, round step 7). The renderer passes the
   * column as it got it; a short one is the transport bug `uploadEntityIds`
   * warns about.
   */
  entityIds: Uint32Array;
  cameraViewProjection: Float32Array; // mat4x4
  canvasWidth: number;
  canvasHeight: number;
  deltaTime: number;
  /** Physics debug lines (Phase 16): 8 f32 per line [ax,ay,bx,by,r,g,b,a]. */
  physicsDebugLines?: Float32Array;
  /**
   * Ambient light (Phase 17): r, g, b, intensity. The light buffer is cleared
   * to rgb × intensity. From `GPURenderState`, i.e. from WASM.
   */
  ambient?: readonly [number, number, number, number];
  /**
   * Sphere-march step budget per shadowed light pixel
   * (`LightingQuality.shadowSteps`), as point, spot and sprite lights use
   * it; a directional light marches 4x it (`sunShadow` in light-accum.wgsl).
   * `LightAccumStage` writes it capped at 2^30 − 1, so that 4x fits a u32.
   */
  shadowSteps?: number;
  /**
   * SDF oversize multiplier (`LightingQuality.sdfOversize`, default 1.0).
   * Pads `light-seed` / `light-sdf-{a,b}` around the scaled `light-buffer`.
   */
  sdfOversize?: number;
  /** Light-buffer resolution scale in `(0, 1]` (`LightingQuality.bufferScale`, default 0.5). */
  bufferScale?: number;
  /** Device `maxTextureDimension2D` used to clamp padded SDF textures. */
  maxTextureDimension2D?: number;
  /** C5.3: SDF resolution LOD scale in `(0, 1]` relative to `bufferScale`. */
  sdfLodScale?: number;
  /** C5.3: Radiance Cascades GI cascade count (1..6). */
  giCascades?: number;
  /** C5.3: Radiance Cascades deterministic angle offsets. */
  giDeterministic?: boolean;
  /** C5.3: Radiance Cascades indirect bounce gain. */
  giBounceIntensity?: number;
  /** C5.3: maximum SDF sets derived by `deriveLightGroups` (default 16). */
  maxSdfSets?: number;
  /** Compact slot indices from `HyperionStore` (P6c) for O(L+O+R) lighting grouping. */
  lightSlots?: Uint32Array;
  occluderSlots?: Uint32Array;
  receiverSlots?: Uint32Array;
  /**
   * Light layers (design 2026-09-26): the light groups and SDF sets of this
   * frame, from `deriveLightGroups`. Set by the renderer only while the live
   * graph is lit.
   */
  lightGroups?: import('./light-groups').LightGroups;
  /**
   * Transparent sort (phase 5b): live rows with the Transparent bit, already
   * normalised (`normalizeTransparentCount`: a missing count becomes
   * `entityCount`). It bounds the sort's gather; 0 skips the sort.
   */
  transparentCount: number;
  /**
   * Phase 5b: this `render()`'s stamp, in [1, 0xFFFFFFFE] (`nextFrameStamp`,
   * a counter of the renderer's closure, so it survives graph swaps). The
   * sort's gather writes it into the `transparent-args` header, which proves
   * the gather ran in this frame.
   */
  frameStamp: number;
  /** C4.1: per-entity extended render state (blend, alphaTest, scissor, stencil, alphaMask, material, plugin prim). */
  readonly entityRenderState?: import('./entity-render-state').EntityRenderState;
  /** C4.2: linear RGBA scene clear color `[r, g, b, a]`. */
  readonly clearColor?: readonly [number, number, number, number];
  /** C4.2: multi-camera viewports evaluated in sequence on `scene-hdr`. */
  readonly viewports?: readonly import('../types').CameraViewport[];
  /** C4.3: number of currently selected entities (`0` lets OutlinePass skip all GPU work). */
  readonly selectedCount?: number;
  /** C4.5: optional material bind group resolver for Group 3. */
  readonly resolveMaterialBindGroup?: (materialId: number, entityExtBuffer: GPUBuffer) => GPUBindGroup | null;
  /** C4.5: optional custom shader module resolver for materials with `wgslFragment`. */
  readonly resolveMaterialModule?: (materialId: number) => GPUShaderModule | null;
}

export interface RenderPass {
  readonly name: string;
  readonly reads: string[];
  readonly writes: string[];
  readonly optional: boolean;
  setup(device: GPUDevice, resources: import('./resource-pool').ResourcePool): void;
  prepare(device: GPUDevice, frame: FrameState): void;
  /**
   * @param stage Only while the GPU profiler measures this frame, and never
   *   for a node with `profile: false`: the passes this pass opens after
   *   `stage('x')` are timed as `name/x`. It is undefined in an unmeasured
   *   frame and for a node kept out of the profiler, so a pass must work the
   *   same without it.
   */
  execute(encoder: GPUCommandEncoder, frame: FrameState,
          resources: import('./resource-pool').ResourcePool,
          stage?: (name: string) => void): void;
  /** False keeps every pass this node opens out of the GPU profiler. */
  readonly profile?: boolean;
  resize(width: number, height: number): void;
  destroy(): void;
}
