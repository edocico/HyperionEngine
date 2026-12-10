import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRenderer, wireDeviceLostHandler, type AcquiredWebGpuDevice } from './renderer';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeStubDevice() {
  let lostResolve!: (info: { reason: string; message: string }) => void;
  const lost = new Promise<{ reason: string; message: string }>((r) => {
    lostResolve = r;
  });
  const device = {
    lost,
    features: new Set<string>(),
    destroy: vi.fn(),
  } as unknown as GPUDevice;
  return { device, lostResolve };
}

function makeAcquired(device: GPUDevice): AcquiredWebGpuDevice {
  return {
    adapter: { info: { vendor: 'amd', architecture: 'rdna-3' } } as unknown as GPUAdapter,
    device,
    compressedFormat: null,
    useSubgroups: false,
    hasSubgroupId: false,
    timestampSupported: false,
  };
}

describe('createRenderer device.lost & startup error guard (Step 10)', () => {
  it('suppresses spurious device-lost with reason "destroyed" when startup fails after device.lost wiring', async () => {
    const { device, lostResolve } = makeStubDevice();
    const preAcquired = makeAcquired(device);
    const onDeviceLost = vi.fn();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const canvas = { getContext: vi.fn(() => null) } as unknown as OffscreenCanvas;
    await expect(
      createRenderer(canvas, onDeviceLost, undefined, preAcquired),
    ).rejects.toThrow('Failed to acquire WebGPU canvas context');

    // Caller (e.g. Mode A render-worker-runtime) cleans up preAcquired device:
    lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    await Promise.resolve();

    expect(onDeviceLost).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('destroys self-acquired GPUDevice and suppresses destroyed lost notification when startup fails without preAcquired', async () => {
    const { device, lostResolve } = makeStubDevice();
    (device as unknown as { destroy: ReturnType<typeof vi.fn> }).destroy.mockImplementation(() => {
      lostResolve({ reason: 'destroyed', message: '' });
    });
    const fakeAdapter = {
      info: { vendor: 'amd', architecture: 'rdna-3', device: '', subgroupMinSize: 32, subgroupMaxSize: 64 },
      features: new Set<string>(),
      limits: { maxTextureDimension2D: 8192 },
      requestDevice: vi.fn(async () => device),
    };
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => fakeAdapter),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onDeviceLost = vi.fn();

    const canvas = { getContext: vi.fn(() => null) } as unknown as OffscreenCanvas;
    await expect(createRenderer(canvas, onDeviceLost)).rejects.toThrow(
      'Failed to acquire WebGPU canvas context',
    );
    await Promise.resolve();
    await Promise.resolve();

    expect((device as unknown as { destroy: ReturnType<typeof vi.fn> }).destroy).toHaveBeenCalledTimes(1);
    expect(onDeviceLost).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    infoSpy.mockRestore();
  });

  it('wireDeviceLostHandler ignores clean destroyed reason only when destroyed() is true and resolves fallback reasons', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Case 1: clean destroy -> suppressed
    const d1 = makeStubDevice();
    const cb1 = vi.fn();
    wireDeviceLostHandler(d1.device, cb1, () => true);
    d1.lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    expect(cb1).not.toHaveBeenCalled();

    // Case 2: unexpected destroy reason while NOT destroyed -> forwarded
    const d2 = makeStubDevice();
    const cb2 = vi.fn();
    wireDeviceLostHandler(d2.device, cb2, () => false);
    d2.lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    expect(cb2).toHaveBeenCalledWith('destroyed');

    // Case 3: message wins over reason; empty message & empty reason falls back to 'unknown'
    const d3 = makeStubDevice();
    const cb3 = vi.fn();
    wireDeviceLostHandler(d3.device, cb3, () => false);
    d3.lostResolve({ reason: '', message: '' });
    await Promise.resolve();
    expect(cb3).toHaveBeenCalledWith('unknown');

    expect(errSpy).toHaveBeenCalledTimes(2);
  });
});
