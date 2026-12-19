import type { FrameState, RenderPass } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import type { ParticleSystem } from '../../particle-system';

/**
 * RenderGraph pass for GPU particles (C5.4).
 *
 * Runs on linear `scene-hdr` AFTER `ForwardPass` (and lighting) and BEFORE
 * `BloomPass`, `OutlinePass`, and `FinalCompositePass` (`fxaa-tonemap`), so
 * additive/emissive particles feed directly into HDR bloom and tonemapping.
 */
export class ParticlePass implements RenderPass {
  readonly name = 'particles';
  readonly reads = ['scene-hdr'];
  readonly writes = ['scene-hdr'];
  readonly optional = true;

  constructor(private readonly particleSystem: ParticleSystem) {}

  setup(_device: GPUDevice, _resources: ResourcePool): void {
    // Pipelines and emitter buffers are owned by ParticleSystem.
  }

  prepare(_device: GPUDevice, _frame: FrameState): void {
    // Uniform uploads happen inside ParticleSystem.simulate()/render().
  }

  execute(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    resources: ResourcePool,
    stage?: (name: string) => void,
  ): void {
    if (this.particleSystem.emitterCount === 0) return;
    const sceneHdr = resources.getTextureView('scene-hdr');
    if (!sceneHdr) return;

    this.particleSystem.simulate(encoder, frame.deltaTime ?? 0, undefined, stage);
    const lightGroupCount = frame.lightGroups?.groups?.length ?? 0;
    this.particleSystem.render(
      encoder,
      sceneHdr,
      frame.cameraViewProjection,
      resources,
      lightGroupCount,
      undefined,
      stage,
    );
  }

  resize(_width: number, _height: number): void {
    // Resolution-independent; renders into the active scene-hdr view.
  }

  destroy(): void {
    // ParticleSystem lifecycle is owned by the renderer, not individual graph swaps.
  }
}
