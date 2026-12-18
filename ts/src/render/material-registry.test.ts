import { describe, it, expect, vi } from 'vitest';
import { MaterialRegistry, composeMaterialShader, composeCustomPrimitiveShader } from './material-registry';
import type { TextureHandle } from '../types';

function makeDevice() {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08 };
  const writes: Float32Array[] = [];
  const destroyed: unknown[] = [];
  const bindGroups: GPUBindGroupDescriptor[] = [];
  const shaderCodes: string[] = [];

  const device = {
    createBuffer: (d: GPUBufferDescriptor) => {
      const b = { size: d.size, label: d.label, destroy: vi.fn(() => destroyed.push(b)) };
      return b;
    },
    createShaderModule: (d: GPUShaderModuleDescriptor) => {
      shaderCodes.push(d.code);
      return { code: d.code };
    },
    createBindGroup: (d: GPUBindGroupDescriptor) => {
      bindGroups.push(d);
      return { entries: [...d.entries] };
    },
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(async () => null),
    queue: {
      writeBuffer: (_buf: unknown, _off: number, data: ArrayBuffer | ArrayBufferView) => {
        const ab = data instanceof ArrayBuffer ? data : (data.buffer as ArrayBuffer);
        writes.push(new Float32Array(ab.slice(0)));
      },
    },
  } as unknown as GPUDevice;

  return { device, writes, destroyed, bindGroups, shaderCodes };
}

describe('MaterialRegistry (C4.5)', () => {
  it('registers materials with 64 B uniform buffer, resolves Group 3 with entityExt, and updates uniforms without recreating BindGroups', () => {
    const { device, writes, destroyed, bindGroups } = makeDevice();
    const reg = new MaterialRegistry();
    const defTex = { label: 'default-tex' } as unknown as GPUTextureView;
    const customTex = { label: 'mat-tex' } as unknown as GPUTextureView;
    const extBuf = { label: 'entity-ext' } as unknown as GPUBuffer;
    const sampler = { label: 'mat-sampler' } as unknown as GPUSampler;
    const bgl3 = { label: 'bgl3' } as unknown as GPUBindGroupLayout;

    reg.attachDevice(device, bgl3, defTex, sampler, (h) => (h === (42 as TextureHandle) ? customTex : null));

    expect(() => reg.register(0, {})).toThrow(/integer >= 1/);
    reg.register(3, { uniforms: [1, 2, 3, 4], texture: 42 as TextureHandle });
    expect(reg.has(3)).toBe(true);
    expect(writes[0]).toHaveLength(16);
    expect(Array.from(writes[0].slice(0, 5))).toEqual([1, 2, 3, 4, 0]);

    const bg1 = reg.getBindGroup(3, extBuf);
    const bg2 = reg.getBindGroup(3, extBuf);
    expect(bg1).toBe(bg2);
    expect(bindGroups).toHaveLength(1);
    const entries = [...bindGroups[0].entries];
    expect(entries[1].resource).toBe(customTex);
    expect((entries[3].resource as { buffer: unknown }).buffer).toBe(extBuf);

    // Updating uniforms mutates buffer contents only
    expect(reg.updateUniforms(3, [9, 8, 7])).toBe(true);
    expect(writes).toHaveLength(2);
    expect(Array.from(writes[1].slice(0, 4))).toEqual([9, 8, 7, 0]);
    expect(bindGroups).toHaveLength(1);

    // Unregistering destroys uniformBuffer
    expect(reg.unregister(3)).toBe(true);
    expect(reg.has(3)).toBe(false);
    expect(destroyed).toHaveLength(1);
    reg.destroy();
  });

  it('composes custom material fragment & primitive 64..127 shaders and invokes GPU error scope validation', async () => {
    const { device, shaderCodes } = makeDevice();
    const reg = new MaterialRegistry();
    reg.configureSources('// PRELUDE', '// QUAD');
    reg.attachDevice(
      device,
      {} as GPUBindGroupLayout,
      {} as GPUTextureView,
      {} as GPUSampler,
    );

    reg.register(5, {
      wgslFragment: 'fn material_fs(in: VertexOutput) -> vec4f { return vec4f(material.p0.rgb, 1.0); }',
    });
    expect(reg.getModule(5)).toBeTruthy();
    expect(shaderCodes[0]).toContain('@vertex');
    expect(shaderCodes[0]).toContain('@fragment');
    expect(shaderCodes[0]).toContain('material_fs(in)');
    expect((device.pushErrorScope as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('validation');

    const matComposed = composeMaterialShader('// P', '// Q', 'fn material_fs(in: VertexOutput) -> vec4f { return vec4f(1.0); }');
    expect(matComposed).toContain('applyLighting(in, applyEntityCutoutAndMask(in, material_fs(in)))');

    const primComposed = composeCustomPrimitiveShader('// P', '// Q', 'fn custom_fs(in: VertexOutput) -> vec4f { return vec4f(1.0); }');
    expect(primComposed).toContain('custom_fs(in)');
    reg.destroy();
  });
});
