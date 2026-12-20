import type { HyperionPlugin, MaterialDescriptor } from 'hyperion-engine';

export type GridStyle = 'lines' | 'dots';

export interface GridEntityHandleLike {
  readonly id: number;
  position(x: number, y: number): GridEntityHandleLike;
  scale(sx: number, sy: number): GridEntityHandleLike;
  depth(d: number): GridEntityHandleLike;
  transparent(): GridEntityHandleLike;
  receivesLight(enabled: boolean): GridEntityHandleLike;
  pickable(enabled: boolean): GridEntityHandleLike;
  visible(v: boolean): GridEntityHandleLike;
  material(id: number): GridEntityHandleLike;
  destroy(): void;
}

export interface GridEngineLike {
  readonly viewportSize: readonly [number, number];
  readonly cam: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly zoomLevel: number;
    readonly rotation?: number;
  };
  registerMaterial(id: number, descriptor: MaterialDescriptor): void;
  updateMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]): void;
  unregisterMaterial(id: number): void;
  spawn(options?: { mode?: '2d' | '3d' }): GridEntityHandleLike;
}

export interface AdaptiveGridStep {
  readonly minorStep: number;
  readonly majorStep: number;
  readonly minorFade: number;
}

export interface InfiniteGridOptions {
  materialId?: number;
  style?: GridStyle;
  baseSpacing?: number;
  subdivisions?: number;
  minPixelSpacing?: number;
  lineWidthPx?: number;
  minorColor?: readonly [number, number, number, number];
  majorColor?: readonly [number, number, number, number];
  showAxes?: boolean;
  depth?: number;
  visible?: boolean;
}

/**
 * WGSL Bind Group 3 fragment shader for an anti-aliased infinite world-space grid.
 *
 * Uniform layout (`material.p0..p3`):
 * - `p0`: `(centerX, centerY, spanX, spanY)`
 * - `p1`: `(minorStep, majorStep, lineWidthPx, styleCode)`
 *         where `styleCode = style (0=lines, 1=dots) + (showAxes ? 0 : 2)`
 * - `p2`: `(minorR, minorG, minorB, minorAlpha)`
 * - `p3`: `(majorR, majorG, majorB, majorAlpha)`
 *
 * Note: ForwardPass uses premultiplied source-over (`one`, `one-minus-src-alpha`),
 * so colors are converted via `srgbToLinear()` and premultiplied by `outAlpha`.
 */
export const INFINITE_GRID_WGSL = `
fn grid_line_coverage(coord: vec2f, step: f32, fw: vec2f, widthPx: f32) -> f32 {
    let safeStep = max(step, 1e-5);
    let cell = abs(fract(coord / safeStep - 0.5) - 0.5) * safeStep / fw;
    let dist = min(cell.x, cell.y);
    let halfW = max(widthPx, 0.5) * 0.5;
    return 1.0 - smoothstep(halfW - 0.5, halfW + 0.75, dist);
}

fn grid_dot_coverage(coord: vec2f, step: f32, fw: vec2f, radiusPx: f32) -> f32 {
    let safeStep = max(step, 1e-5);
    let cell = (fract(coord / safeStep + 0.5) - 0.5) * safeStep / fw;
    let dist = length(cell);
    return 1.0 - smoothstep(radiusPx - 0.45, radiusPx + 0.65, dist);
}

fn material_fs(in: VertexOutput) -> vec4f {
    let center = material.p0.xy;
    let span = material.p0.zw;
    let worldPos = center + (in.uv - vec2f(0.5, 0.5)) * span;
    // Uniform control flow before fwidth() for strict WebGPU derivative uniformity.
    let fw = max(fwidth(worldPos), vec2f(1e-6, 1e-6));

    let minorStep = material.p1.x;
    let majorStep = material.p1.y;
    let lineWidthPx = max(material.p1.z, 0.75);
    let rawCode = u32(max(material.p1.w, 0.0) + 0.1);
    let isDots = (rawCode & 1u) != 0u;
    let showAxes = (rawCode & 2u) == 0u;

    let minorCov = select(
        grid_line_coverage(worldPos, minorStep, fw, lineWidthPx),
        grid_dot_coverage(worldPos, minorStep, fw, lineWidthPx * 1.15),
        isDots,
    );
    let majorCov = select(
        grid_line_coverage(worldPos, majorStep, fw, lineWidthPx + 0.35),
        grid_dot_coverage(worldPos, majorStep, fw, lineWidthPx * 1.8),
        isDots,
    );

    let minorA = minorCov * material.p2.a;
    let majorA = majorCov * material.p3.a;
    let minorLin = srgbToLinear(material.p2.rgb);
    let majorLin = srgbToLinear(material.p3.rgb);

    // Source-over composite minor -> major
    var rgb = mix(minorLin * minorA, majorLin, majorA);
    var outAlpha = majorA + minorA * (1.0 - majorA);

    if (showAxes) {
        let axisDistX = abs(worldPos.y) / fw.y;
        let axisDistY = abs(worldPos.x) / fw.x;
        let xAxisCov = 1.0 - smoothstep(0.6, 1.85, axisDistX);
        let yAxisCov = 1.0 - smoothstep(0.6, 1.85, axisDistY);
        let xAxisA = xAxisCov * 0.55;
        let yAxisA = yAxisCov * 0.55;
        let xAxisLin = srgbToLinear(vec3f(0.95, 0.36, 0.42));
        let yAxisLin = srgbToLinear(vec3f(0.24, 0.82, 0.58));

        rgb = xAxisLin * xAxisA + rgb * (1.0 - xAxisA);
        outAlpha = xAxisA + outAlpha * (1.0 - xAxisA);
        rgb = yAxisLin * yAxisA + rgb * (1.0 - yAxisA);
        outAlpha = yAxisA + outAlpha * (1.0 - yAxisA);
    }

    if (outAlpha < 0.002) {
        discard;
    }
    return vec4f(rgb, outAlpha);
}
`;

export function computeAdaptiveGridStep(
  worldUnitsPerPx: number,
  baseSpacing = 1,
  subdivisions = 5,
  minPixelSpacing = 18,
): AdaptiveGridStep {
  const safeBase = Math.max(1e-4, baseSpacing);
  const safeSub = Math.max(2, Math.floor(subdivisions));
  const safeWpp = Math.max(1e-6, worldUnitsPerPx);
  const targetWorld = safeWpp * Math.max(4, minPixelSpacing);
  const ratio = targetWorld / safeBase;
  const level = Math.ceil(Math.log(Math.max(ratio, 1e-12)) / Math.log(safeSub));
  const minorStep = safeBase * Math.pow(safeSub, level);
  const majorStep = minorStep * safeSub;
  const minorPx = minorStep / safeWpp;
  const minorFade = Math.max(0, Math.min(1, (minorPx - minPixelSpacing * 0.75) / (minPixelSpacing * 1.25)));
  return { minorStep, majorStep, minorFade };
}

export class InfiniteGrid {
  readonly materialId: number;
  private readonly engine: GridEngineLike;
  private readonly entity: GridEntityHandleLike;
  private readonly uniforms = new Float32Array(16);
  private style: GridStyle;
  private baseSpacing: number;
  private subdivisions: number;
  private minPixelSpacing: number;
  private lineWidthPx: number;
  private minorColor: [number, number, number, number];
  private majorColor: [number, number, number, number];
  private showAxes: boolean;
  private destroyed = false;

  constructor(engine: GridEngineLike, options: InfiniteGridOptions = {}) {
    this.engine = engine;
    this.materialId = options.materialId ?? 101;
    this.style = options.style ?? 'lines';
    this.baseSpacing = options.baseSpacing ?? 1;
    this.subdivisions = options.subdivisions ?? 5;
    this.minPixelSpacing = options.minPixelSpacing ?? 18;
    this.lineWidthPx = options.lineWidthPx ?? 1.0;
    this.minorColor = options.minorColor ? [...options.minorColor] as [number, number, number, number] : [0.58, 0.68, 0.86, 0.22];
    this.majorColor = options.majorColor ? [...options.majorColor] as [number, number, number, number] : [0.72, 0.82, 0.96, 0.40];
    this.showAxes = options.showAxes ?? true;

    this.packUniforms();
    this.engine.registerMaterial(this.materialId, {
      uniforms: this.uniforms,
      wgslFragment: INFINITE_GRID_WGSL,
    });

    // In Hyperion 2D, `z = 0.0 - depth` (`systems.rs:70`), so positive depth is farther (background).
    this.entity = this.engine.spawn({ mode: '2d' })
      .depth(options.depth ?? 500)
      .transparent()
      .receivesLight(false)
      .pickable(false)
      .material(this.materialId);

    if (options.visible === false) {
      this.entity.visible(false);
    }

    this.syncToCamera();
  }

  get entityId(): number {
    return this.entity.id;
  }

  get currentStyle(): GridStyle {
    return this.style;
  }

  setStyle(style: GridStyle): void {
    this.style = style;
    this.syncToCamera();
  }

  setVisible(visible: boolean): void {
    if (this.destroyed) return;
    this.entity.visible(visible);
  }

  setOptions(partial: Partial<Omit<InfiniteGridOptions, 'materialId'>>): void {
    if (partial.style !== undefined) this.style = partial.style;
    if (partial.baseSpacing !== undefined) this.baseSpacing = partial.baseSpacing;
    if (partial.subdivisions !== undefined) this.subdivisions = partial.subdivisions;
    if (partial.minPixelSpacing !== undefined) this.minPixelSpacing = partial.minPixelSpacing;
    if (partial.lineWidthPx !== undefined) this.lineWidthPx = partial.lineWidthPx;
    if (partial.minorColor !== undefined) this.minorColor = [...partial.minorColor] as [number, number, number, number];
    if (partial.majorColor !== undefined) this.majorColor = [...partial.majorColor] as [number, number, number, number];
    if (partial.showAxes !== undefined) this.showAxes = partial.showAxes;
    if (partial.depth !== undefined) this.entity.depth(partial.depth);
    if (partial.visible !== undefined) this.entity.visible(partial.visible);
    this.syncToCamera();
  }

  private packUniforms(): { cx: number; cy: number; span: number } {
    const cx = this.engine.cam.x;
    const cy = this.engine.cam.y;
    const camW = Math.max(1e-3, this.engine.cam.width);
    const camH = Math.max(1e-3, this.engine.cam.height);
    // Cover full rotated viewport with generous margin.
    const span = Math.hypot(camW, camH) * 1.15;
    const vpH = Math.max(1, this.engine.viewportSize[1]);
    const worldUnitsPerPx = camH / vpH;
    const step = computeAdaptiveGridStep(
      worldUnitsPerPx,
      this.baseSpacing,
      this.subdivisions,
      this.minPixelSpacing,
    );
    const styleCode = (this.style === 'dots' ? 1 : 0) | (this.showAxes ? 0 : 2);

    this.uniforms[0] = cx;
    this.uniforms[1] = cy;
    this.uniforms[2] = span;
    this.uniforms[3] = span;
    this.uniforms[4] = step.minorStep;
    this.uniforms[5] = step.majorStep;
    this.uniforms[6] = this.lineWidthPx;
    this.uniforms[7] = styleCode;
    this.uniforms[8] = this.minorColor[0];
    this.uniforms[9] = this.minorColor[1];
    this.uniforms[10] = this.minorColor[2];
    this.uniforms[11] = this.minorColor[3] * step.minorFade;
    this.uniforms[12] = this.majorColor[0];
    this.uniforms[13] = this.majorColor[1];
    this.uniforms[14] = this.majorColor[2];
    this.uniforms[15] = this.majorColor[3];
    return { cx, cy, span };
  }

  syncToCamera(): void {
    if (this.destroyed) return;
    const { cx, cy, span } = this.packUniforms();
    this.entity.position(cx, cy).scale(span, span);
    this.engine.updateMaterialUniforms(this.materialId, this.uniforms);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.entity.destroy(); } catch { /* ignore if engine already torn down */ }
    try { this.engine.unregisterMaterial(this.materialId); } catch { /* ignore */ }
  }
}

export function createInfiniteGridPlugin(options: InfiniteGridOptions = {}): HyperionPlugin {
  return {
    name: 'hyperion-canvas-infinite-grid',
    version: '0.1.0',
    install(ctx) {
      const instance = new InfiniteGrid(ctx.engine as unknown as GridEngineLike, options);
      const syncFn = () => {
        instance.syncToCamera();
      };
      ctx.systems.addPreTick(syncFn);
      return () => {
        ctx.systems.removePreTick(syncFn);
        instance.destroy();
      };
    },
  };
}
