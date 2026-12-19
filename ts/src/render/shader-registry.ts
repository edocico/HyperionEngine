import preludeShaderCode from '../shaders/primitives/prelude.wgsl?raw';
import quadShaderCode from '../shaders/primitives/quad.wgsl?raw';
import lineShaderCode from '../shaders/primitives/line.wgsl?raw';
import msdfShaderCode from '../shaders/primitives/msdf-text.wgsl?raw';
import bezierShaderCode from '../shaders/primitives/bezier.wgsl?raw';
import gradientShaderCode from '../shaders/primitives/gradient.wgsl?raw';
import boxShadowShaderCode from '../shaders/primitives/box-shadow.wgsl?raw';
import cullShaderCode from '../shaders/cull.wgsl?raw';
import fxaaShaderCode from '../shaders/fxaa-tonemap.wgsl?raw';
import selectionSeedShaderCode from '../shaders/selection-seed.wgsl?raw';
import jfaShaderCode from '../shaders/jfa.wgsl?raw';
import debugLineShaderCode from '../shaders/debug-line.wgsl?raw';
import outlineCompositeShaderCode from '../shaders/outline-composite.wgsl?raw';
import bloomShaderCode from '../shaders/bloom.wgsl?raw';
import particleSimulateCode from '../shaders/particle-simulate.wgsl?raw';
import particleRenderCode from '../shaders/particle-render.wgsl?raw';
import scatterShaderCode from '../shaders/scatter.wgsl?raw';
import transparentGatherShaderCode from '../shaders/transparent-gather.wgsl?raw';
import transparentSortShaderCode from '../shaders/transparent-sort.wgsl?raw';
import sdfJfaShaderCode from '../shaders/sdf-jfa.wgsl?raw';
import lightAccumShaderCode from '../shaders/light-accum.wgsl?raw';
import radianceCascadesShaderCode from '../shaders/radiance-cascades.wgsl?raw';
import { composeTypeModules, composeUberModule, type PrimitivePieces } from './primitive-shaders';
import { prepareShaderSource } from './passes/cull-pass';
import { dispatchHmrPiece, dispatchHmrPass } from './hmr-registry';

export interface CullSubgroupConfig {
  useSubgroups: boolean;
  subgroupSize: number;
  useSubgroupId: boolean;
}

export interface ForwardShaderSources {
  readonly primitiveSources: Record<number, string>;
  uberSource: string;
}

/**
 * Per-renderer mutable shader registry (C1.1).
 * Isolates all WGSL sources, primitive pieces, and subgroup config per Renderer
 * instance so multiple canvases/renderers can hot-reload and configure pipelines
 * independently with zero cross-instance global state.
 */
export interface ShaderRegistry extends ForwardShaderSources {
  readonly primitivePieces: PrimitivePieces;
  readonly primitiveSources: Record<number, string>;
  uberSource: string;
  readonly cullSubgroupConfig: CullSubgroupConfig;
  cull: string;
  scatter: string;
  transparentGather: string;
  transparentSort: string;
  fxaaTonemap: string;
  bloom: string;
  outlineSeed: string;
  outlineJfa: string;
  outlineComposite: string;
  sdfJfa: string;
  lightAccum: string;
  radianceCascades: string;
  debugLine: string;
  particleSimulate: string;
  particleRender: string;
  publishPrimitiveShaders(): void;
}

export interface CreateShaderRegistryOptions {
  cullSubgroupConfig?: Partial<CullSubgroupConfig>;
}

export function createShaderRegistry(options: CreateShaderRegistryOptions = {}): ShaderRegistry {
  const cullSubgroupConfig: CullSubgroupConfig = {
    useSubgroups: options.cullSubgroupConfig?.useSubgroups ?? false,
    subgroupSize: options.cullSubgroupConfig?.subgroupSize ?? 32,
    useSubgroupId: options.cullSubgroupConfig?.useSubgroupId ?? false,
  };

  const primitivePieces: PrimitivePieces = {
    prelude: preludeShaderCode,
    libraries: {
      0: quadShaderCode,      // Quad
      1: lineShaderCode,      // Line
      2: msdfShaderCode,      // SDFGlyph (MSDF text)
      3: bezierShaderCode,    // BezierPath
      4: gradientShaderCode,  // Gradient
      5: boxShadowShaderCode, // BoxShadow
    },
  };

  const registry: ShaderRegistry = {
    primitivePieces,
    primitiveSources: {},
    uberSource: '',
    cullSubgroupConfig,
    cull: prepareShaderSource(
      cullShaderCode,
      cullSubgroupConfig.useSubgroups,
      cullSubgroupConfig.useSubgroups && cullSubgroupConfig.useSubgroupId,
    ),
    scatter: scatterShaderCode,
    transparentGather: transparentGatherShaderCode,
    transparentSort: transparentSortShaderCode,
    fxaaTonemap: fxaaShaderCode,
    bloom: bloomShaderCode,
    outlineSeed: selectionSeedShaderCode,
    outlineJfa: jfaShaderCode,
    outlineComposite: outlineCompositeShaderCode,
    sdfJfa: sdfJfaShaderCode,
    lightAccum: lightAccumShaderCode,
    radianceCascades: radianceCascadesShaderCode,
    debugLine: debugLineShaderCode,
    particleSimulate: particleSimulateCode,
    particleRender: particleRenderCode,
    publishPrimitiveShaders(): void {
      // Compose in place: LightGroupsPass and hot-reload probes hold this object.
      Object.assign(this.primitiveSources, composeTypeModules(this.primitivePieces));
      this.uberSource = composeUberModule(this.primitivePieces);
    },
  };

  registry.publishPrimitiveShaders();
  return registry;
}

// Register Vite HMR shader acceptors once in the module that directly imports the WGSL sources.
if (import.meta.hot) {
  import.meta.hot.accept('../shaders/primitives/prelude.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('prelude', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/quad.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('quad', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/line.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('line', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/msdf-text.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('msdf-text', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/bezier.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('bezier', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/gradient.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('gradient', mod.default);
  });
  import.meta.hot.accept('../shaders/primitives/box-shadow.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPiece('box-shadow', mod.default);
  });
  import.meta.hot.accept('../shaders/cull.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('cull', mod.default);
  });
  import.meta.hot.accept('../shaders/fxaa-tonemap.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('fxaa-tonemap', mod.default);
  });
  import.meta.hot.accept('../shaders/selection-seed.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('selection-seed', mod.default);
  });
  import.meta.hot.accept('../shaders/jfa.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('jfa', mod.default);
  });
  import.meta.hot.accept('../shaders/outline-composite.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('outline-composite', mod.default);
  });
  import.meta.hot.accept('../shaders/bloom.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('bloom', mod.default);
  });
  import.meta.hot.accept('../shaders/scatter.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('scatter', mod.default);
  });
  import.meta.hot.accept('../shaders/transparent-gather.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('transparent-gather', mod.default);
  });
  import.meta.hot.accept('../shaders/transparent-sort.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('transparent-sort', mod.default);
  });
  import.meta.hot.accept('../shaders/sdf-jfa.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('sdf-jfa', mod.default);
  });
  import.meta.hot.accept('../shaders/light-accum.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('light-accum', mod.default);
  });
  import.meta.hot.accept('../shaders/particle-simulate.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('particle-simulate', mod.default);
  });
  import.meta.hot.accept('../shaders/particle-render.wgsl?raw', (mod) => {
    if (mod) dispatchHmrPass('particle-render', mod.default);
  });
}
