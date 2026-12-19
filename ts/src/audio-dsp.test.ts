import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BiquadFilterEffect,
  ConvolverEffect,
  CustomNodeEffect,
  DynamicsCompressorEffect,
  generateImpulseResponse,
} from './audio-dsp';
import {
  HYPERION_DSP_PROCESSOR_NAME,
  HYPERION_DSP_WORKLET_SOURCE,
  HyperionWorkletEffect,
  clearAudioWasmCache,
  isAudioWorkletSupported,
  loadAudioWasmBytes,
  loadWorkletModule,
  processHyperionDspSample,
  registerHyperionWorklet,
} from './audio-worklet';
import { AudioMixer } from './audio-mixer';

function mockAudioParam(initial = 0) {
  const param: Record<string, unknown> = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => { param.value = v; }),
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn((v: number) => { param.value = v; }),
    linearRampToValueAtTime: vi.fn((v: number) => { param.value = v; }),
    exponentialRampToValueAtTime: vi.fn((v: number) => { param.value = v; }),
  };
  return param;
}

function mockGainNode() {
  return {
    gain: mockAudioParam(1),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
  };
}

function mockAudioContext(withWorklet = false) {
  const buffers: Array<{ channels: Float32Array[]; sampleRate: number; length: number }> = [];
  const ctx: Record<string, unknown> = {
    currentTime: 0,
    sampleRate: 48000,
    destination: { kind: 'destination' },
    createGain: vi.fn(() => mockGainNode()),
    createBiquadFilter: vi.fn(() => ({
      type: 'lowpass' as BiquadFilterType,
      frequency: mockAudioParam(1000),
      Q: mockAudioParam(1),
      gain: mockAudioParam(0),
      detune: mockAudioParam(0),
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createConvolver: vi.fn(() => ({
      buffer: null as AudioBuffer | null,
      normalize: true,
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createDynamicsCompressor: vi.fn(() => ({
      threshold: mockAudioParam(-24),
      knee: mockAudioParam(30),
      ratio: mockAudioParam(12),
      attack: mockAudioParam(0.003),
      release: mockAudioParam(0.25),
      reduction: -6.5,
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createBuffer: vi.fn((channels: number, length: number, sampleRate: number) => {
      const ch = Array.from({ length: channels }, () => new Float32Array(length));
      buffers.push({ channels: ch, sampleRate, length });
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (i: number) => ch[i],
      };
    }),
  };
  if (withWorklet) {
    ctx.audioWorklet = { addModule: vi.fn(async () => {}) };
  }
  return ctx as unknown as AudioContext & {
    audioWorklet?: { addModule: ReturnType<typeof vi.fn> };
    createBiquadFilter: ReturnType<typeof vi.fn>;
    createConvolver: ReturnType<typeof vi.fn>;
    createDynamicsCompressor: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Audio DSP effects (C8.3)', () => {
  it('generateImpulseResponse is deterministic, respects decay, reverse, and stereoWidth', () => {
    const ctx = mockAudioContext();
    const ir1 = generateImpulseResponse(ctx, { duration: 0.1, decay: 2, seed: 123, stereoWidth: 1 });
    const ir2 = generateImpulseResponse(ctx, { duration: 0.1, decay: 2, seed: 123, stereoWidth: 1 });
    expect(ir1.length).toBe(4800);
    expect(ir1.getChannelData(0)).toEqual(ir2.getChannelData(0));
    expect(ir1.getChannelData(1)).toEqual(ir2.getChannelData(1));

    const irMono = generateImpulseResponse(ctx, { duration: 0.1, decay: 2, seed: 123, stereoWidth: 0 });
    expect(irMono.getChannelData(0)).toEqual(irMono.getChannelData(1));

    const irRev = generateImpulseResponse(ctx, { duration: 0.1, decay: 3, seed: 99, reverse: true });
    const revData = irRev.getChannelData(0);
    const headEnergy = Math.abs(revData[10]) + Math.abs(revData[50]);
    const tailEnergy = Math.abs(revData[revData.length - 10]) + Math.abs(revData[revData.length - 50]);
    expect(tailEnergy).toBeGreaterThan(headEnergy);
  });

  it('BiquadFilterEffect configures params, wet/dry bypass, and integrates with AudioMixer', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    const fx = new BiquadFilterEffect(ctx, {
      id: 'lp',
      type: 'lowpass',
      frequency: 800,
      Q: 2,
      wet: 0.7,
    });
    expect(fx.kind).toBe('biquad');
    expect(fx.node.type).toBe('lowpass');
    expect(fx.node.frequency.value).toBe(800);
    expect(fx.node.Q.value).toBe(2);

    fx.setParams({ frequency: 1200, gain: 3 }, 0.1);
    expect(fx.node.frequency.value).toBe(1200);
    expect(fx.node.gain.value).toBe(3);

    fx.setBypass(true);
    expect(fx.bypass).toBe(true);
    fx.setBypass(false);
    expect(fx.bypass).toBe(false);

    mixer.addEffect('sfx', fx);
    expect(mixer.getEffects('sfx')).toHaveLength(1);
    mixer.clearEffects('sfx');
    mixer.destroy();
  });

  it('ConvolverEffect generates procedural IR, supports setBuffer/setWet/setDry/bypass', () => {
    const ctx = mockAudioContext();
    const fx = new ConvolverEffect(ctx, { reverb: { duration: 0.05, seed: 7 }, wet: 0.4, dry: 0.8 });
    expect(fx.kind).toBe('convolver');
    expect(fx.node.buffer).not.toBeNull();
    fx.setProceduralReverb({ duration: 0.02, seed: 9 });
    expect(fx.node.buffer?.length).toBe(960);
    fx.setWet(0.6);
    fx.setDry(0.5);
    fx.setBypass(true);
    expect(fx.bypass).toBe(true);
    fx.destroy();
    fx.destroy(); // idempotent
  });

  it('DynamicsCompressorEffect configures params and reports finite reduction', () => {
    const ctx = mockAudioContext();
    const fx = new DynamicsCompressorEffect(ctx, {
      threshold: -18,
      knee: 12,
      ratio: 6,
      attack: 0.01,
      release: 0.15,
      makeupGain: 1.5,
    });
    expect(fx.kind).toBe('compressor');
    expect(fx.node.threshold.value).toBe(-18);
    expect(fx.node.ratio.value).toBe(6);
    expect(fx.getReduction()).toBe(-6.5);
    fx.setParams({ threshold: -30 }, 0.05);
    expect(fx.node.threshold.value).toBe(-30);
    fx.setBypass(true);
    expect(fx.bypass).toBe(true);
    fx.destroy();
  });

  it('CustomNodeEffect wraps an arbitrary node pair with wet/dry bypass', () => {
    const ctx = mockAudioContext();
    const custom = mockGainNode();
    const fx = new CustomNodeEffect(ctx, custom as unknown as AudioNode, { id: 'custom-fx', wet: 0.5 });
    expect(fx.kind).toBe('custom');
    expect(fx.id).toBe('custom-fx');
    fx.setBypass(true);
    expect(fx.bypass).toBe(true);
    fx.destroy();
  });
});

describe('AudioWorklet DSP processor (C8.3)', () => {
  it('exposes self-contained worklet source registering hyperion-dsp-processor', () => {
    expect(HYPERION_DSP_PROCESSOR_NAME).toBe('hyperion-dsp-processor');
    expect(HYPERION_DSP_WORKLET_SOURCE).toContain('AudioWorkletProcessor');
    expect(HYPERION_DSP_WORKLET_SOURCE).toContain('registerProcessor');
    expect(HYPERION_DSP_WORKLET_SOURCE).toContain(HYPERION_DSP_PROCESSOR_NAME);
  });

  it('processHyperionDspSample applies bypass, drive, bitcrush, downsample, and stereo width deterministically', () => {
    const state = { holdL: 0, holdR: 0, counter: 0 };
    const clean = processHyperionDspSample([0.4, -0.4], state, {
      drive: 0,
      bits: 16,
      downsample: 1,
      stereoWidth: 1,
      bypass: 1,
    });
    expect(clean[0]).toBeCloseTo(0.4, 6);
    expect(clean[1]).toBeCloseTo(-0.4, 6);

    const driven = processHyperionDspSample([0.5, -0.5], state, {
      drive: 0.8,
      bits: 16,
      downsample: 1,
      stereoWidth: 1,
      bypass: 0,
    });
    expect(Math.abs(driven[0])).toBeGreaterThan(0.5);
    expect(driven[0]).toBeCloseTo(-driven[1], 6);

    // stereoWidth = 0 collapses to mono (L === R)
    const mono = processHyperionDspSample([0.8, 0.2], state, {
      drive: 0,
      bits: 16,
      downsample: 1,
      stereoWidth: 0,
      bypass: 0,
    });
    expect(mono[0]).toBeCloseTo(mono[1], 6);
    expect(mono[0]).toBeCloseTo(0.5, 5);

    // downsample holds sample across consecutive ticks
    const holdState = { holdL: 0, holdR: 0, counter: 0 };
    const s1 = processHyperionDspSample([0.7, 0.7], holdState, {
      drive: 0,
      bits: 16,
      downsample: 4,
      stereoWidth: 1,
      bypass: 0,
    });
    const s2 = processHyperionDspSample([-0.5, -0.5], holdState, {
      drive: 0,
      bits: 16,
      downsample: 4,
      stereoWidth: 1,
      bypass: 0,
    });
    expect(s2[0]).toBeCloseTo(s1[0], 6);
  });

  it('deduplicates Blob registration, revokes URL, and returns false when unsupported', async () => {
    const unsupportedCtx = mockAudioContext(false);
    expect(isAudioWorkletSupported(unsupportedCtx)).toBe(false);
    expect(await registerHyperionWorklet(unsupportedCtx)).toBe(false);

    const createObjectURL = vi.fn(() => 'blob:mock-worklet');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    vi.stubGlobal('AudioWorkletNode', class FakeWorkletNode {
      parameters = new Map([
        ['drive', mockAudioParam(0)],
        ['bits', mockAudioParam(16)],
        ['downsample', mockAudioParam(1)],
        ['stereoWidth', mockAudioParam(1)],
        ['bypass', mockAudioParam(0)],
      ]);
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: vi.fn(),
        close: vi.fn(),
      };
      connect = vi.fn().mockReturnThis();
      disconnect = vi.fn();
    });

    const ctx = mockAudioContext(true);
    expect(isAudioWorkletSupported(ctx)).toBe(true);
    const r1 = await registerHyperionWorklet(ctx);
    const r2 = await registerHyperionWorklet(ctx);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(ctx.audioWorklet!.addModule).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-worklet');

    await loadWorkletModule(ctx, '/custom-fx.js');
    await loadWorkletModule(ctx, '/custom-fx.js');
    expect(ctx.audioWorklet!.addModule).toHaveBeenCalledTimes(2);

    const fx = new HyperionWorkletEffect(ctx, { drive: 0.3, bits: 8 });
    expect(fx.kind).toBe('worklet');
    expect(fx.backend).toBe('js');
    const meters: unknown[] = [];
    fx.onMeter((m) => meters.push(m));
    fx.node.port.onmessage?.({ data: { type: 'meter', peakL: 0.5, peakR: 0.4, rmsL: 0.2, rmsR: 0.2, gainReductionDb: -1.5 } } as MessageEvent);
    expect(meters).toHaveLength(1);
    expect(fx.getMeter()?.peakL).toBe(0.5);
    expect(fx.getMeter()?.gainReductionDb).toBe(-1.5);
    fx.node.port.onmessage?.({ data: { type: 'backend', backend: 'wasm' } } as MessageEvent);
    expect(await fx.waitUntilReady(100)).toBe('wasm');
    expect(fx.backend).toBe('wasm');
    fx.reset();
    expect(fx.node.port.postMessage).toHaveBeenCalledWith({ type: 'reset' });
    fx.setBypass(true);
    expect(fx.bypass).toBe(true);
    fx.destroy();
    expect(fx.node.port.postMessage).toHaveBeenCalledWith({ type: 'destroy' });
    expect(fx.node.port.close).toHaveBeenCalledTimes(1);
  });

  it('loads real hyperion_audio.wasm (imports===0) and processes 128-sample blocks through SVF, Freeverb, DC blocker, and Limiter', async () => {
    clearAudioWasmCache();
    const bytes = await loadAudioWasmBytes();
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect(bytes!.byteLength).toBeGreaterThan(0);

    const mod = new WebAssembly.Module(bytes!);
    expect(WebAssembly.Module.imports(mod)).toHaveLength(0);
    const inst = new WebAssembly.Instance(mod, {});
    const ex = inst.exports as {
      memory: WebAssembly.Memory;
      audio_dsp_create(sr: number): number;
      audio_dsp_destroy(h: number): number;
      audio_dsp_input_left_ptr(h: number): number;
      audio_dsp_input_right_ptr(h: number): number;
      audio_dsp_output_left_ptr(h: number): number;
      audio_dsp_output_right_ptr(h: number): number;
      audio_dsp_set_core(h: number, d: number, b: number, ds: number, w: number, dc: number, bp: number): void;
      audio_dsp_set_svf(h: number, mode: number, cut: number, q: number): void;
      audio_dsp_set_reverb(h: number, mix: number, room: number, damp: number, width: number): void;
      audio_dsp_set_limiter(h: number, en: number, th: number, rel: number): void;
      audio_dsp_process(h: number, frames: number): number;
      audio_dsp_meter_peak_l(h: number): number;
      audio_dsp_meter_rms_l(h: number): number;
      audio_dsp_meter_gain_reduction_db(h: number): number;
    };

    const h = ex.audio_dsp_create(48000);
    expect(h).toBeGreaterThan(0);
    ex.audio_dsp_set_core(h, 0.25, 16, 1, 1.1, 1, 0);
    ex.audio_dsp_set_svf(h, 1, 4000, 0.8);
    ex.audio_dsp_set_reverb(h, 0.2, 0.6, 0.4, 1.0);
    ex.audio_dsp_set_limiter(h, 1, 0.6, 60);

    const buf = ex.memory.buffer;
    const inL = new Float32Array(buf, ex.audio_dsp_input_left_ptr(h) >>> 0, 128);
    const inR = new Float32Array(buf, ex.audio_dsp_input_right_ptr(h) >>> 0, 128);
    const outL = new Float32Array(buf, ex.audio_dsp_output_left_ptr(h) >>> 0, 128);

    let idx = 0;
    for (let b = 0; b < 6; b++) {
      for (let i = 0; i < 128; i++) {
        const s = Math.sin((2 * Math.PI * 220 * idx) / 48000);
        inL[i] = s * 1.8;
        inR[i] = s * 1.5;
        idx++;
      }
      expect(ex.audio_dsp_process(h, 128)).toBe(128);
    }

    expect(Number.isFinite(outL[127])).toBe(true);
    expect(ex.audio_dsp_meter_peak_l(h)).toBeLessThanOrEqual(0.601);
    expect(ex.audio_dsp_meter_rms_l(h)).toBeGreaterThan(0);
    expect(ex.audio_dsp_meter_gain_reduction_db(h)).toBeLessThan(0);
    expect(ex.audio_dsp_destroy(h)).toBe(1);
  });
});
