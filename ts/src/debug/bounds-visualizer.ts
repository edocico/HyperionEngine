import type { HyperionPlugin, PluginCleanup } from '../plugin';
import type { PluginContext } from '../plugin-context';
import type { HookFn } from '../game-loop';
import { LineBatchPass } from '../render/passes/debug-line-pass';
import { MAX_FINITE_BOUND_RADIUS, shouldSkipBoundEntity } from '../spatial-grid';

const SEGMENTS_PER_CIRCLE = 16;
const VERTS_PER_ENTITY = SEGMENTS_PER_CIRCLE * 2;
export { MAX_FINITE_BOUND_RADIUS };

export interface BoundsVisualizerOptions {
  /** Keyboard key to toggle visualization. Default: 'F2'. */
  toggleKey?: string;
  /** Maximum entities to visualize. Default: 1000. */
  maxEntities?: number;
}

const DEFAULT_OPTIONS: Required<BoundsVisualizerOptions> = {
  toggleKey: 'F2',
  maxEntities: 1000,
};

/**
 * Bounds Visualizer RenderPass — draws circle wireframes for bounding spheres.
 *
 * Uses the existing SystemViews bounds data (from GPU SoA buffers) to generate
 * circle vertices on the TS side. Drawing is inherited from LineBatchPass
 * (Phase 16), which closed the Phase 10b stub with a real line-list pipeline.
 */
export class BoundsVisualizerPass extends LineBatchPass {
  constructor(maxEntities: number) {
    super('bounds-visualizer', maxEntities * VERTS_PER_ENTITY);
  }

  /** Generate circle vertices from SystemViews bounds data (TS-side). */
  generateFromBounds(bounds: Float32Array, entityCount: number, renderMeta?: Uint32Array): void {
    const TAU = Math.PI * 2;
    let written = 0;

    for (let i = 0; i < entityCount; i++) {
      if (written + VERTS_PER_ENTITY > this.maxVerts) break;
      if (shouldSkipBoundEntity(bounds, i, renderMeta)) continue;

      const base = i * 4;
      const cx = bounds[base];
      const cy = bounds[base + 1];
      const cz = bounds[base + 2];
      const r = bounds[base + 3];
      if (!Number.isFinite(cz)) continue;

      for (let seg = 0; seg < SEGMENTS_PER_CIRCLE; seg++) {
        const a0 = TAU * seg / SEGMENTS_PER_CIRCLE;
        const a1 = TAU * (seg + 1) / SEGMENTS_PER_CIRCLE;

        const vi = (written + seg * 2) * 3;
        const ci = (written + seg * 2) * 4;

        this.vertStaging[vi] = cx + r * Math.cos(a0);
        this.vertStaging[vi + 1] = cy + r * Math.sin(a0);
        this.vertStaging[vi + 2] = cz;

        this.vertStaging[vi + 3] = cx + r * Math.cos(a1);
        this.vertStaging[vi + 4] = cy + r * Math.sin(a1);
        this.vertStaging[vi + 5] = cz;

        // Green for all (TS side doesn't know active/inactive)
        this.colorStaging[ci] = 0; this.colorStaging[ci + 1] = 1;
        this.colorStaging[ci + 2] = 0; this.colorStaging[ci + 3] = 0.8;
        this.colorStaging[ci + 4] = 0; this.colorStaging[ci + 5] = 1;
        this.colorStaging[ci + 6] = 0; this.colorStaging[ci + 7] = 0.8;
      }

      written += VERTS_PER_ENTITY;
    }

    this.vertexCount = written;
  }

}

/**
 * Bounds Visualizer plugin — shows bounding sphere wireframes for all entities.
 * Toggle with F2 (configurable). Part of @hyperion-plugin/devtools.
 *
 * Uses SystemViews bounds data (zero-cost, already available) for circle generation.
 * No entity lifecycle management, no pool pressure.
 */
export function boundsVisualizerPlugin(options?: BoundsVisualizerOptions): HyperionPlugin {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  return {
    name: 'bounds-visualizer',
    version: '0.1.0',

    install(ctx: PluginContext): PluginCleanup | void {
      const engine = ctx.engine as { input?: { onKey(key: string, fn: (code: string) => void): () => void } };
      const inputApi = ctx.input ?? engine.input;

      // Headless build: no renderer available.
      if (!ctx.rendering) return;

      // Mode A worker-side overlay path (Render Worker holds the GPUDevice).
      if (!ctx.gpu) {
        let enabled = true;
        let unsubKey: (() => void) | undefined;
        if (inputApi?.onKey) {
          unsubKey = inputApi.onKey(opts.toggleKey, () => {
            enabled = !enabled;
            ctx.rendering?.updateWorkerPass('bounds-visualizer', { enabled, maxItems: opts.maxEntities });
          });
        }
        ctx.rendering.registerWorkerPass('bounds-visualizer', 'hyperion:bounds-visualizer', {
          enabled: true,
          maxItems: opts.maxEntities,
        });
        return () => {
          ctx.rendering?.unregisterWorkerPass('bounds-visualizer');
          unsubKey?.();
        };
      }

      const pass = new BoundsVisualizerPass(opts.maxEntities);
      let enabled = true;

      // Toggle via keyboard
      let unsubKey: (() => void) | undefined;
      if (inputApi?.onKey) {
        unsubKey = inputApi.onKey(opts.toggleKey, () => {
          enabled = !enabled;
          pass.setEnabled(enabled);
        });
      }

      // PostTick hook: generate vertices from SystemViews bounds
      // An empty world regenerates too (zero circles): returning early left the
      // last frame's circles drawn over it.
      const hookFn: HookFn = (_dt, views) => {
        if (!enabled || !views) return;
        if (views.renderMeta !== undefined) {
          pass.generateFromBounds(views.bounds, views.entityCount, views.renderMeta);
        } else {
          pass.generateFromBounds(views.bounds, views.entityCount);
        }
      };

      ctx.systems.addPostTick(hookFn);
      ctx.rendering.addPass(pass);

      return () => {
        ctx.systems.removePostTick(hookFn);
        ctx.rendering!.removePass('bounds-visualizer');
        unsubKey?.();
        pass.destroy();
      };
    },
  };
}
