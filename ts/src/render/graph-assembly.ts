import { RenderGraph } from './render-graph';
import type { RenderPass } from './render-pass';

/** Which optional chains the renderer has switched on. */
export interface GraphMode {
  outlines: boolean;
  bloom: boolean;
  /**
   * Lighting backend 'lit' (Phase 17). Orthogonal to post-processing: it adds
   * the light chain before ForwardPass and makes ForwardPass read its output.
   */
  lighting: boolean;
}

/**
 * Constructs — only constructs — the passes of one graph. No GPU work here:
 * pass constructors need no device, and `setup()` runs later, once the graph
 * is known to compile (see RenderGraphHost).
 */
export interface GraphPassFactories {
  scene(mode: GraphMode): RenderPass[];
  outline(): RenderPass[];
  bloom(): RenderPass;
  fxaaTonemap(): RenderPass;
  lighting(): RenderPass[];
}

export interface ComposedGraph {
  graph: RenderGraph;
  /** The renderer's own passes in `graph` — not the external ones. */
  owned: RenderPass[];
}

/**
 * Compose the renderer's RenderGraph for `mode` and compile it. Pure: no pass
 * is set up.
 *
 * `BloomPass` and `OutlinePass` are orthogonal read-modify-write passes over
 * linear `scene-hdr`, and `FinalCompositePass` (`fxaa-tonemap`) is ALWAYS the
 * single swapchain composite before external overlays:
 *
 *   scene -> [lighting] -> [bloom] -> [outline] -> fxaa-tonemap -> [external]
 */
export function composeRenderGraph(
  mode: GraphMode,
  factories: GraphPassFactories,
  external: Iterable<RenderPass>,
): ComposedGraph {
  const owned: RenderPass[] = [...factories.scene(mode)];
  if (mode.lighting) owned.push(...factories.lighting());
  if (mode.bloom) owned.push(factories.bloom());
  if (mode.outlines) owned.push(...factories.outline());
  owned.push(factories.fxaaTonemap());

  const graph = new RenderGraph();
  for (const pass of owned) graph.addPass(pass);
  for (const pass of external) graph.addPass(pass);
  graph.compile();
  return { graph, owned };
}
