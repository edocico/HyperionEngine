import { describe, it, expect, vi } from 'vitest';
import { createShaderRegistry } from './shader-registry';
import { registerHmrSink, dispatchHmrPiece, dispatchHmrPass, _resetHmrSinksForTest } from './hmr-registry';
import { ScatterPass } from './passes/scatter-pass';
import { CullPass } from './passes/cull-pass';
import { ForwardPass } from './passes/forward-pass';
import { FinalCompositePass } from './passes/fxaa-tonemap-pass';
import { BloomPass } from './passes/bloom-pass';
import { TransparentSortPass } from './passes/transparent-sort-pass';
import { SdfChainStage } from './passes/sdf-chain-stage';
import { OutlinePass } from './passes/outline-pass';
import { LightAccumStage } from './passes/light-accum-stage';
import { LineBatchPass } from './passes/debug-line-pass';

describe('ShaderRegistry & multi-instance isolation (C1.1)', () => {
  it('isolates primitive shaders, pass sources, and Cull subgroup config across instances', () => {
    const a = createShaderRegistry({
      cullSubgroupConfig: { useSubgroups: true, subgroupSize: 32, useSubgroupId: true },
    });
    const b = createShaderRegistry({
      cullSubgroupConfig: { useSubgroups: false, subgroupSize: 32, useSubgroupId: false },
    });

    const origQuadB = b.primitiveSources[0];
    const origUberB = b.uberSource;
    const origCullB = b.cull;

    a.primitivePieces.libraries[0] = '// custom quad library A';
    a.publishPrimitiveShaders();
    a.cull = '// custom cull A';
    a.cullSubgroupConfig.useSubgroups = false;

    expect(a.primitiveSources[0]).toContain('// custom quad library A');
    expect(a.uberSource).toContain('// custom quad library A');
    expect(b.primitiveSources[0]).toBe(origQuadB);
    expect(b.uberSource).toBe(origUberB);
    expect(b.cull).toBe(origCullB);
    expect(b.cullSubgroupConfig).toEqual({ useSubgroups: false, subgroupSize: 32, useSubgroupId: false });
  });

  it('removes all 16 legacy mutable static shader/subgroup fields from RenderPass classes', () => {
    expect('SHADER_SOURCE' in ScatterPass).toBe(false);
    expect('SHADER_SOURCE' in CullPass).toBe(false);
    expect('SUBGROUP_CONFIG' in CullPass).toBe(false);
    expect('SHADER_SOURCES' in ForwardPass).toBe(false);
    expect('SHADER_SOURCE' in ForwardPass).toBe(false);
    expect('UBER_SOURCE' in ForwardPass).toBe(false);
    expect('SHADER_SOURCE' in FinalCompositePass).toBe(false);
    expect('SHADER_SOURCE' in BloomPass).toBe(false);
    expect('GATHER_SOURCE' in TransparentSortPass).toBe(false);
    expect('SORT_SOURCE' in TransparentSortPass).toBe(false);
    expect('SHADER_SOURCE' in SdfChainStage).toBe(false);
    expect('SEED_SHADER_SOURCE' in OutlinePass).toBe(false);
    expect('JFA_SHADER_SOURCE' in OutlinePass).toBe(false);
    expect('COMPOSITE_SHADER_SOURCE' in OutlinePass).toBe(false);
    expect('SHADER_SOURCE' in LightAccumStage).toBe(false);
    expect('SHADER_SOURCE' in LineBatchPass).toBe(false);
  });

  it('deregisters HMR sinks cleanly when a renderer is destroyed', () => {
    _resetHmrSinksForTest();
    const sinkA = { offerPiece: vi.fn(), recompilePass: vi.fn() };
    const sinkB = { offerPiece: vi.fn(), recompilePass: vi.fn() };

    const unregisterA = registerHmrSink(sinkA);
    const unregisterB = registerHmrSink(sinkB);

    dispatchHmrPiece('quad', '// v1');
    dispatchHmrPass('cull', '// cull v1');
    expect(sinkA.offerPiece).toHaveBeenCalledWith('quad', '// v1');
    expect(sinkB.offerPiece).toHaveBeenCalledWith('quad', '// v1');

    unregisterA();
    dispatchHmrPiece('quad', '// v2');
    dispatchHmrPass('cull', '// cull v2');

    expect(sinkA.offerPiece).toHaveBeenCalledTimes(1);
    expect(sinkA.recompilePass).toHaveBeenCalledTimes(1);
    expect(sinkB.offerPiece).toHaveBeenCalledTimes(2);
    expect(sinkB.recompilePass).toHaveBeenCalledTimes(2);

    unregisterB();
    _resetHmrSinksForTest();
  });
});
