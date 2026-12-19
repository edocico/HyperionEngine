import type { AudioEffect } from './audio-types';
import { wasmUrl as audioWasmUrl } from './wasm-asset-audio';

export const HYPERION_DSP_PROCESSOR_NAME = 'hyperion-dsp-processor';

/** Requested execution backend for `HyperionWorkletEffect`. */
export type WorkletBackendMode = 'auto' | 'wasm' | 'js';

/** Active execution backend reported by `HyperionDspProcessor`. */
export type ActiveWorkletBackend = 'wasm' | 'js';

/** State Variable Filter mode matching `crates/hyperion-audio`. */
export type SvfFilterMode = 'off' | 'lowpass' | 'highpass' | 'bandpass' | 'notch';

const SVF_MODE_TO_ID: Record<SvfFilterMode, number> = {
  off: 0,
  lowpass: 1,
  highpass: 2,
  bandpass: 3,
  notch: 4,
};

/** Parameters for Hyperion's built-in `AudioWorklet` DSP processor. */
export interface HyperionDspParams {
  /** Soft-clip saturation amount in `[0, 1]`. Default: `0`. */
  drive?: number;
  /** Bit-depth quantization in `[1, 16]`. Default: `16`. */
  bits?: number;
  /** Sample-and-hold decimation factor in `[1, 32]`. Default: `1`. */
  downsample?: number;
  /** Mid/side stereo width in `[0, 2]` (`0`=mono, `1`=normal, `2`=wide). Default: `1`. */
  stereoWidth?: number;
  /** Enable 10 Hz 1st-order DC blocker. Default: `true`. */
  dcBlock?: boolean | number;
  /** Bypass flag (`0` = active, `1` = bypassed). Default: `0`. */
  bypass?: number;
  /** Stereo SVF filter mode. Default: `'off'`. */
  svfMode?: SvfFilterMode;
  /** Stereo SVF cutoff frequency in Hz (`20..20000`). Default: `1000`. */
  svfCutoff?: number;
  /** Stereo SVF resonance Q (`0.5..16`). Default: `0.707`. */
  svfQ?: number;
  /** Algorithmic Freeverb wet mix (`0..1`). Default: `0` (bypassed). */
  reverbMix?: number;
  /** Algorithmic Freeverb room size (`0..1`). Default: `0.5`. */
  reverbRoomSize?: number;
  /** Algorithmic Freeverb high-frequency damping (`0..1`). Default: `0.4`. */
  reverbDamping?: number;
  /** Algorithmic Freeverb stereo width (`0..1`). Default: `1`. */
  reverbWidth?: number;
  /** Enable stereo-linked lookahead peak limiter. Default: `false`. */
  limiterEnabled?: boolean | number;
  /** Limiter ceiling threshold (`0.1..1.0`). Default: `0.95`. */
  limiterThreshold?: number;
  /** Limiter release time in milliseconds (`5..500`). Default: `80`. */
  limiterReleaseMs?: number;
}

/** Options passed when creating a `HyperionWorkletEffect`. */
export interface WorkletDspOptions extends HyperionDspParams {
  id?: string;
  /** Requested backend (`'auto'` tries WASM then falls back to JS). Default: `'auto'`. */
  backend?: WorkletBackendMode;
  /** Optional pre-fetched `hyperion_audio.wasm` bytes (copied before transfer). */
  wasmBytes?: ArrayBuffer;
}

/** Mutable per-stream state for `processHyperionDspSample`. */
export interface HyperionDspSampleState {
  holdL: number;
  holdR: number;
  counter: number;
}

/** Meter reading emitted by the worklet processor when metering is enabled. */
export interface WorkletMeterData {
  readonly peakL: number;
  readonly peakR: number;
  readonly rmsL: number;
  readonly rmsR: number;
  readonly gainReductionDb: number;
}

/**
 * Pure TypeScript reference implementation of `HyperionDspProcessor`'s core
 * per-sample stereo DSP math (for deterministic unit testing).
 */
export function processHyperionDspSample(
  input: readonly [number, number],
  state: HyperionDspSampleState,
  params: {
    drive: number;
    bits: number;
    downsample: number;
    stereoWidth: number;
    bypass: number;
  },
): [number, number] {
  if (params.bypass >= 0.5) {
    return [input[0], input[1]];
  }

  let l = input[0];
  let r = input[1];

  // Sample-and-hold decimation
  const ds = Math.max(1, Math.min(32, Math.round(params.downsample)));
  if (state.counter <= 0) {
    state.holdL = l;
    state.holdR = r;
    state.counter = ds;
  }
  state.counter--;
  l = state.holdL;
  r = state.holdR;

  // Soft-clip saturation
  const drive = Math.max(0, Math.min(1, params.drive));
  if (drive > 0) {
    const k = 1 + drive * 9;
    const norm = Math.tanh(k) || 1;
    l = Math.tanh(k * l) / norm;
    r = Math.tanh(k * r) / norm;
  }

  // Bitcrusher quantization
  const bits = Math.max(1, Math.min(16, params.bits));
  if (bits < 16) {
    const levels = Math.pow(2, bits);
    l = Math.round(l * levels) / levels;
    r = Math.round(r * levels) / levels;
  }

  // Mid/side stereo width
  const width = Math.max(0, Math.min(2, params.stereoWidth));
  if (width !== 1) {
    const mid = (l + r) * 0.5;
    const side = (l - r) * 0.5 * width;
    l = mid + side;
    r = mid - side;
  }

  return [l, r];
}

let cachedAudioWasmPromise: Promise<ArrayBuffer | null> | null = null;

/**
 * Lazily fetch and cache `hyperion_audio.wasm` bytes on the main thread.
 * Handles both Node (`file:` via `node:fs/promises`) and browser (`fetch`).
 * Returns `null` (never throws) when unavailable so `AudioWorklet` falls back to JS.
 */
export function loadAudioWasmBytes(): Promise<ArrayBuffer | null> {
  if (cachedAudioWasmPromise) return cachedAudioWasmPromise;

  cachedAudioWasmPromise = (async () => {
    try {
      if (audioWasmUrl.protocol === 'file:') {
        const fsModule = 'node:fs/promises';
        const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
          readFile: (path: URL) => Promise<Uint8Array>;
        };
        const raw = await readFile(audioWasmUrl);
        return raw.buffer instanceof ArrayBuffer &&
          raw.byteOffset === 0 &&
          raw.byteLength === raw.buffer.byteLength
          ? raw.buffer
          : raw.slice().buffer;
      }

      const resp = await fetch(audioWasmUrl);
      if (!resp.ok) {
        cachedAudioWasmPromise = null;
        return null;
      }
      return await resp.arrayBuffer();
    } catch {
      cachedAudioWasmPromise = null;
      return null;
    }
  })();

  return cachedAudioWasmPromise;
}

/** Clear cached `hyperion_audio.wasm` bytes (intended for tests). */
export function clearAudioWasmCache(): void {
  cachedAudioWasmPromise = null;
}

/**
 * Self-contained JavaScript source loaded into `AudioWorkletGlobalScope`.
 * Zero imports, zero runtime allocations inside `process()`.
 * Uses `crates/hyperion-audio` WASM kernel when `processorOptions.wasmBytes` is provided,
 * falling back transparently to the built-in JS DSP implementation.
 */
export const HYPERION_DSP_WORKLET_SOURCE = `
class HyperionDspProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'drive', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'downsample', defaultValue: 1, minValue: 1, maxValue: 32, automationRate: 'k-rate' },
      { name: 'stereoWidth', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'dcBlock', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'bypass', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'svfMode', defaultValue: 0, minValue: 0, maxValue: 4, automationRate: 'k-rate' },
      { name: 'svfCutoff', defaultValue: 1000, minValue: 20, maxValue: 20000, automationRate: 'k-rate' },
      { name: 'svfQ', defaultValue: 0.70710677, minValue: 0.5, maxValue: 16, automationRate: 'k-rate' },
      { name: 'reverbMix', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'reverbRoomSize', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'reverbDamping', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'reverbWidth', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'limiterEnabled', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'limiterThreshold', defaultValue: 0.95, minValue: 0.1, maxValue: 1, automationRate: 'k-rate' },
      { name: 'limiterReleaseMs', defaultValue: 80, minValue: 5, maxValue: 500, automationRate: 'k-rate' },
    ];
  }

  constructor(options) {
    super();
    this._holdL = 0;
    this._holdR = 0;
    this._counter = 0;
    this._dcR = Math.max(0.9, Math.min(0.9999, 1 - (2 * Math.PI * 10) / sampleRate));
    this._dcPrevInL = 0;
    this._dcPrevInR = 0;
    this._dcPrevOutL = 0;
    this._dcPrevOutR = 0;
    this._svfIc1L = 0;
    this._svfIc2L = 0;
    this._svfIc1R = 0;
    this._svfIc2R = 0;
    this._meterEnabled = false;
    this._meterSamples = 0;
    this._meterInterval = 2048;
    this._peakL = 0;
    this._peakR = 0;
    this._sumSqL = 0;
    this._sumSqR = 0;
    this._lastGrDb = 0;
    this._destroyed = false;

    this._backend = 'js';
    this._wasm = null;
    this._wasmHandle = 0;
    this._wasmBuf = null;
    this._inL = null;
    this._inR = null;
    this._outL = null;
    this._outR = null;

    this.port.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (!msg) return;
      if (msg.type === 'meter') {
        this._meterEnabled = Boolean(msg.enabled);
        if (typeof msg.intervalMs === 'number' && msg.intervalMs > 0) {
          this._meterInterval = Math.max(128, Math.floor((sampleRate * msg.intervalMs) / 1000));
        }
        this._meterSamples = 0;
        this._peakL = 0;
        this._peakR = 0;
        this._sumSqL = 0;
        this._sumSqR = 0;
      } else if (msg.type === 'reset') {
        this._resetState();
      } else if (msg.type === 'destroy') {
        this._destroyed = true;
        if (this._wasm && this._wasmHandle) {
          try { this._wasm.audio_dsp_destroy(this._wasmHandle); } catch {}
          this._wasmHandle = 0;
        }
      }
    };

    const po = options && options.processorOptions;
    const requestedBackend = (po && po.backend) || 'auto';
    const wasmBytes = po && po.wasmBytes;
    if (requestedBackend !== 'js' && wasmBytes && typeof WebAssembly !== 'undefined') {
      WebAssembly.instantiate(wasmBytes, {}).then((res) => {
        if (this._destroyed) return;
        const exports = res && res.instance && res.instance.exports;
        if (!exports || typeof exports.audio_dsp_create !== 'function') {
          this.port.postMessage({ type: 'backend', backend: 'js' });
          return;
        }
        const handle = exports.audio_dsp_create(sampleRate);
        if (!handle) {
          this.port.postMessage({ type: 'backend', backend: 'js' });
          return;
        }
        this._wasm = exports;
        this._wasmHandle = handle;
        this._refreshWasmViews();
        this._backend = 'wasm';
        this.port.postMessage({ type: 'backend', backend: 'wasm' });
      }).catch(() => {
        if (!this._destroyed) {
          this.port.postMessage({ type: 'backend', backend: 'js' });
        }
      });
    } else {
      this.port.postMessage({ type: 'backend', backend: 'js' });
    }
  }

  _resetState() {
    this._holdL = 0;
    this._holdR = 0;
    this._counter = 0;
    this._dcPrevInL = 0;
    this._dcPrevInR = 0;
    this._dcPrevOutL = 0;
    this._dcPrevOutR = 0;
    this._svfIc1L = 0;
    this._svfIc2L = 0;
    this._svfIc1R = 0;
    this._svfIc2R = 0;
    if (this._wasm && this._wasmHandle) {
      try { this._wasm.audio_dsp_reset(this._wasmHandle); } catch {}
    }
  }

  _refreshWasmViews() {
    const w = this._wasm;
    const h = this._wasmHandle;
    const buf = w.memory.buffer;
    if (this._wasmBuf === buf && this._inL) return;
    this._wasmBuf = buf;
    const maxBlock = w.audio_dsp_max_block_size();
    this._inL = new Float32Array(buf, w.audio_dsp_input_left_ptr(h) >>> 0, maxBlock);
    this._inR = new Float32Array(buf, w.audio_dsp_input_right_ptr(h) >>> 0, maxBlock);
    this._outL = new Float32Array(buf, w.audio_dsp_output_left_ptr(h) >>> 0, maxBlock);
    this._outR = new Float32Array(buf, w.audio_dsp_output_right_ptr(h) >>> 0, maxBlock);
  }

  _accumulateMeter(peakL, peakR, rmsL, rmsR, frames, grDb) {
    if (!this._meterEnabled) return;
    if (peakL > this._peakL) this._peakL = peakL;
    if (peakR > this._peakR) this._peakR = peakR;
    this._sumSqL += rmsL * rmsL * frames;
    this._sumSqR += rmsR * rmsR * frames;
    if (grDb < this._lastGrDb) this._lastGrDb = grDb;
    this._meterSamples += frames;
    if (this._meterSamples >= this._meterInterval) {
      const n = this._meterSamples;
      this.port.postMessage({
        type: 'meter',
        peakL: this._peakL,
        peakR: this._peakR,
        rmsL: Math.sqrt(this._sumSqL / n),
        rmsR: Math.sqrt(this._sumSqR / n),
        gainReductionDb: this._lastGrDb,
      });
      this._meterSamples = 0;
      this._peakL = 0;
      this._peakR = 0;
      this._sumSqL = 0;
      this._sumSqR = 0;
      this._lastGrDb = 0;
    }
  }

  process(inputs, outputs, parameters) {
    if (this._destroyed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    if (!outL) return true;

    const len = outL.length;
    const inL = input && input.length > 0 ? input[0] : null;
    const inR = input && input.length > 1 ? input[1] : inL;

    if (!inL) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const drive = (parameters.drive && parameters.drive[0]) || 0;
    const bits = (parameters.bits && parameters.bits[0]) || 16;
    const ds = Math.max(1, Math.min(32, Math.round((parameters.downsample && parameters.downsample[0]) || 1)));
    const width = parameters.stereoWidth ? parameters.stereoWidth[0] : 1;
    const dcBlock = parameters.dcBlock ? (parameters.dcBlock[0] >= 0.5 ? 1 : 0) : 1;
    const bypass = (parameters.bypass && parameters.bypass[0]) || 0;
    const svfMode = Math.round((parameters.svfMode && parameters.svfMode[0]) || 0);
    const svfCutoff = (parameters.svfCutoff && parameters.svfCutoff[0]) || 1000;
    const svfQ = (parameters.svfQ && parameters.svfQ[0]) || 0.70710677;
    const reverbMix = (parameters.reverbMix && parameters.reverbMix[0]) || 0;
    const reverbRoomSize = parameters.reverbRoomSize ? parameters.reverbRoomSize[0] : 0.5;
    const reverbDamping = parameters.reverbDamping ? parameters.reverbDamping[0] : 0.4;
    const reverbWidth = parameters.reverbWidth ? parameters.reverbWidth[0] : 1;
    const limiterEnabled = parameters.limiterEnabled ? (parameters.limiterEnabled[0] >= 0.5 ? 1 : 0) : 0;
    const limiterThreshold = parameters.limiterThreshold ? parameters.limiterThreshold[0] : 0.95;
    const limiterReleaseMs = parameters.limiterReleaseMs ? parameters.limiterReleaseMs[0] : 80;

    if (this._backend === 'wasm' && this._wasm && this._wasmHandle) {
      const w = this._wasm;
      const h = this._wasmHandle;
      this._refreshWasmViews();
      const maxBlock = this._inL.length;
      const n = len <= maxBlock ? len : maxBlock;
      for (let i = 0; i < n; i++) {
        this._inL[i] = inL[i];
        this._inR[i] = inR ? inR[i] : inL[i];
      }
      w.audio_dsp_set_core(h, drive, bits, ds, width, dcBlock, bypass >= 0.5 ? 1 : 0);
      w.audio_dsp_set_svf(h, svfMode, svfCutoff, svfQ);
      w.audio_dsp_set_reverb(h, reverbMix, reverbRoomSize, reverbDamping, reverbWidth);
      w.audio_dsp_set_limiter(h, limiterEnabled, limiterThreshold, limiterReleaseMs);
      w.audio_dsp_process(h, n);
      for (let i = 0; i < n; i++) {
        outL[i] = this._outL[i];
        if (outR) outR[i] = this._outR[i];
      }
      this._accumulateMeter(
        w.audio_dsp_meter_peak_l(h),
        w.audio_dsp_meter_peak_r(h),
        w.audio_dsp_meter_rms_l(h),
        w.audio_dsp_meter_rms_r(h),
        n,
        w.audio_dsp_meter_gain_reduction_db(h),
      );
      return true;
    }

    // JS fallback path (zero-alloc)
    if (bypass >= 0.5) {
      for (let i = 0; i < len; i++) {
        outL[i] = inL[i];
        if (outR) outR[i] = inR ? inR[i] : inL[i];
      }
      return true;
    }

    const k = 1 + drive * 9;
    const driveNorm = drive > 0 ? (Math.tanh(k) || 1) : 1;
    const levels = bits < 16 ? Math.pow(2, bits) : 0;
    const safeCut = Math.max(20, Math.min(Math.min(20000, sampleRate * 0.45), svfCutoff));
    const safeQ = Math.max(0.5, Math.min(16, svfQ));
    const g = Math.tan((Math.PI * safeCut) / sampleRate);
    const sk = 1 / safeQ;
    const a1 = 1 / (1 + g * (g + sk));
    const a2 = g * a1;
    const a3 = g * a2;
    let peakL = 0;
    let peakR = 0;
    let sumSqL = 0;
    let sumSqR = 0;

    for (let i = 0; i < len; i++) {
      let l = Number.isFinite(inL[i]) ? inL[i] : 0;
      let r = inR ? (Number.isFinite(inR[i]) ? inR[i] : 0) : l;

      if (this._counter <= 0) {
        this._holdL = l;
        this._holdR = r;
        this._counter = ds;
      }
      this._counter--;
      l = this._holdL;
      r = this._holdR;

      if (drive > 0) {
        l = Math.tanh(k * l) / driveNorm;
        r = Math.tanh(k * r) / driveNorm;
      }

      if (levels > 0) {
        l = Math.round(l * levels) / levels;
        r = Math.round(r * levels) / levels;
      }

      if (svfMode !== 0) {
        const v3L = l - this._svfIc2L;
        const v1L = a1 * this._svfIc1L + a2 * v3L;
        const v2L = this._svfIc2L + a2 * this._svfIc1L + a3 * v3L;
        this._svfIc1L = 2 * v1L - this._svfIc1L;
        this._svfIc2L = 2 * v2L - this._svfIc2L;
        l = svfMode === 1 ? v2L : svfMode === 2 ? l - sk * v1L - v2L : svfMode === 3 ? v1L : l - sk * v1L;

        const v3R = r - this._svfIc2R;
        const v1R = a1 * this._svfIc1R + a2 * v3R;
        const v2R = this._svfIc2R + a2 * this._svfIc1R + a3 * v3R;
        this._svfIc1R = 2 * v1R - this._svfIc1R;
        this._svfIc2R = 2 * v2R - this._svfIc2R;
        r = svfMode === 1 ? v2R : svfMode === 2 ? r - sk * v1R - v2R : svfMode === 3 ? v1R : r - sk * v1R;
      }

      if (width !== 1) {
        const mid = (l + r) * 0.5;
        const side = (l - r) * 0.5 * width;
        l = mid + side;
        r = mid - side;
      }

      if (dcBlock) {
        const yl = l - this._dcPrevInL + this._dcR * this._dcPrevOutL;
        const yr = r - this._dcPrevInR + this._dcR * this._dcPrevOutR;
        this._dcPrevInL = l;
        this._dcPrevInR = r;
        this._dcPrevOutL = Math.abs(yl) < 1e-24 ? 0 : yl;
        this._dcPrevOutR = Math.abs(yr) < 1e-24 ? 0 : yr;
        l = this._dcPrevOutL;
        r = this._dcPrevOutR;
      }

      if (limiterEnabled && Math.abs(l) > limiterThreshold) {
        l = limiterThreshold * Math.tanh(l / limiterThreshold);
      }
      if (limiterEnabled && Math.abs(r) > limiterThreshold) {
        r = limiterThreshold * Math.tanh(r / limiterThreshold);
      }

      outL[i] = l;
      if (outR) outR[i] = r;

      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
      sumSqL += l * l;
      sumSqR += r * r;
    }

    if (len > 0) {
      this._accumulateMeter(peakL, peakR, Math.sqrt(sumSqL / len), Math.sqrt(sumSqR / len), len, 0);
    }
    return true;
  }
}

registerProcessor('${HYPERION_DSP_PROCESSOR_NAME}', HyperionDspProcessor);
`;

const registeredBuiltin = new WeakMap<AudioContext, Promise<boolean>>();
const loadedModules = new WeakMap<AudioContext, Map<string, Promise<void>>>();

/** Return true when `AudioWorklet` APIs are present on the given `AudioContext`. */
export function isAudioWorkletSupported(ctx: AudioContext): boolean {
  return (
    typeof AudioWorkletNode !== 'undefined'
    && Boolean(ctx.audioWorklet)
    && typeof ctx.audioWorklet.addModule === 'function'
  );
}

/**
 * Register Hyperion's built-in DSP `AudioWorkletProcessor` via a same-origin
 * `Blob` URL (deduplicated per `AudioContext` and safely revoked in `finally`).
 * Returns `false` if `AudioWorklet` is unavailable.
 */
export function registerHyperionWorklet(ctx: AudioContext): Promise<boolean> {
  if (!isAudioWorkletSupported(ctx)) {
    return Promise.resolve(false);
  }
  const existing = registeredBuiltin.get(ctx);
  if (existing) return existing;

  const promise = (async () => {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return false;
    }
    const blob = new Blob([HYPERION_DSP_WORKLET_SOURCE], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(url);
      return true;
    } catch {
      registeredBuiltin.delete(ctx);
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  })();

  registeredBuiltin.set(ctx, promise);
  return promise;
}

/** Load an external `AudioWorklet` module URL, deduplicated per `(ctx, url)`. */
export function loadWorkletModule(ctx: AudioContext, url: string): Promise<void> {
  if (!isAudioWorkletSupported(ctx)) {
    return Promise.reject(new Error('AudioWorklet is not supported in this browser.'));
  }
  let map = loadedModules.get(ctx);
  if (!map) {
    map = new Map();
    loadedModules.set(ctx, map);
  }
  const existing = map.get(url);
  if (existing) return existing;

  const promise = ctx.audioWorklet.addModule(url).catch((err) => {
    map!.delete(url);
    throw err;
  });
  map.set(url, promise);
  return promise;
}

let nextWorkletId = 0;

/**
 * `AudioEffect` wrapper around `hyperion-dsp-processor` `AudioWorkletNode`.
 */
export class HyperionWorkletEffect implements AudioEffect {
  readonly id: string;
  readonly kind = 'worklet' as const;
  readonly input: AudioNode;
  readonly output: AudioNode;
  readonly node: AudioWorkletNode;
  private readonly ctx: AudioContext;
  private readonly meterCallbacks = new Set<(data: WorkletMeterData) => void>();
  private readonly backendWaiters = new Set<(b: ActiveWorkletBackend) => void>();
  private lastMeter: WorkletMeterData | null = null;
  private _backend: ActiveWorkletBackend = 'js';
  private backendConfirmed = false;
  private _bypass = false;
  private destroyed = false;

  constructor(
    ctx: AudioContext,
    opts?: WorkletDspOptions,
    wasmBytes?: ArrayBuffer | null,
  ) {
    this.ctx = ctx;
    this.id = opts?.id && opts.id.trim().length > 0 ? opts.id : `worklet-${++nextWorkletId}`;
    const requestedBackend: WorkletBackendMode = opts?.backend ?? 'auto';
    const bytes = opts?.wasmBytes ?? wasmBytes ?? null;
    const transferCopy = requestedBackend !== 'js' && bytes ? bytes.slice(0) : null;

    this.node = new AudioWorkletNode(ctx, HYPERION_DSP_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: {
        backend: requestedBackend,
        wasmBytes: transferCopy,
      },
    });
    this.input = this.node;
    this.output = this.node;

    this.node.port.onmessage = (ev: MessageEvent) => {
      const data = ev?.data as {
        type?: string;
        backend?: ActiveWorkletBackend;
        peakL?: number;
        peakR?: number;
        rmsL?: number;
        rmsR?: number;
        gainReductionDb?: number;
      } | undefined;
      if (data?.type === 'backend' && (data.backend === 'wasm' || data.backend === 'js')) {
        this._backend = data.backend;
        this.backendConfirmed = true;
        for (const resolve of [...this.backendWaiters]) {
          this.backendWaiters.delete(resolve);
          resolve(data.backend);
        }
        return;
      }
      if (data?.type === 'meter') {
        const reading: WorkletMeterData = {
          peakL: data.peakL ?? 0,
          peakR: data.peakR ?? 0,
          rmsL: data.rmsL ?? 0,
          rmsR: data.rmsR ?? 0,
          gainReductionDb: data.gainReductionDb ?? 0,
        };
        this.lastMeter = reading;
        for (const cb of [...this.meterCallbacks]) {
          try { cb(reading); } catch { /* isolate callback errors */ }
        }
      }
    };

    if (opts) {
      this.setParams(opts);
    }
  }

  /** Currently active backend inside the `AudioWorkletProcessor` (`'wasm'` or `'js'`). */
  get backend(): ActiveWorkletBackend {
    return this._backend;
  }

  /** Wait until the processor reports which backend (`'wasm'` or `'js'`) initialized. */
  waitUntilReady(timeoutMs = 2000): Promise<ActiveWorkletBackend> {
    if (this.backendConfirmed || this.destroyed) {
      return Promise.resolve(this._backend);
    }
    return new Promise<ActiveWorkletBackend>((resolve) => {
      const timer = setTimeout(() => {
        this.backendWaiters.delete(onReady);
        resolve(this._backend);
      }, Math.max(0, timeoutMs));
      const onReady = (b: ActiveWorkletBackend): void => {
        clearTimeout(timer);
        resolve(b);
      };
      this.backendWaiters.add(onReady);
    });
  }

  get bypass(): boolean {
    return this._bypass;
  }

  setParams(params: HyperionDspParams, rampSec = 0): void {
    const now = this.ctx.currentTime;
    const paramMap = this.node.parameters as unknown as { get?: (k: string) => AudioParam | undefined } | undefined;
    const setOne = (name: string, val: number | undefined): void => {
      if (val === undefined || !Number.isFinite(val)) return;
      const param = paramMap?.get?.(name);
      if (!param) return;
      if (rampSec > 0 && typeof param.setTargetAtTime === 'function') {
        param.setTargetAtTime(val, now, Math.max(1e-4, rampSec / 3));
        return;
      }
      param.setValueAtTime?.(val, now);
      param.value = val;
    };

    setOne('drive', params.drive);
    setOne('bits', params.bits);
    setOne('downsample', params.downsample);
    setOne('stereoWidth', params.stereoWidth);
    if (params.dcBlock !== undefined) {
      setOne('dcBlock', typeof params.dcBlock === 'boolean' ? (params.dcBlock ? 1 : 0) : params.dcBlock);
    }
    if (params.svfMode !== undefined) {
      setOne('svfMode', SVF_MODE_TO_ID[params.svfMode] ?? 0);
    }
    setOne('svfCutoff', params.svfCutoff);
    setOne('svfQ', params.svfQ);
    setOne('reverbMix', params.reverbMix);
    setOne('reverbRoomSize', params.reverbRoomSize);
    setOne('reverbDamping', params.reverbDamping);
    setOne('reverbWidth', params.reverbWidth);
    if (params.limiterEnabled !== undefined) {
      setOne(
        'limiterEnabled',
        typeof params.limiterEnabled === 'boolean' ? (params.limiterEnabled ? 1 : 0) : params.limiterEnabled,
      );
    }
    setOne('limiterThreshold', params.limiterThreshold);
    setOne('limiterReleaseMs', params.limiterReleaseMs);
    if (params.bypass !== undefined) {
      this._bypass = params.bypass >= 0.5;
      setOne('bypass', this._bypass ? 1 : 0);
    }
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.setParams({ bypass: bypass ? 1 : 0 });
  }

  reset(): void {
    if (this.destroyed) return;
    this.node.port.postMessage({ type: 'reset' });
  }

  onMeter(cb: (data: WorkletMeterData) => void, intervalMs = 50): () => void {
    const wasEmpty = this.meterCallbacks.size === 0;
    this.meterCallbacks.add(cb);
    if (wasEmpty) {
      this.node.port.postMessage({ type: 'meter', enabled: true, intervalMs });
    }
    return () => {
      this.meterCallbacks.delete(cb);
      if (this.meterCallbacks.size === 0 && !this.destroyed) {
        this.node.port.postMessage({ type: 'meter', enabled: false });
      }
    };
  }

  getMeter(): WorkletMeterData | null {
    return this.lastMeter;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.meterCallbacks.clear();
    for (const resolve of [...this.backendWaiters]) {
      this.backendWaiters.delete(resolve);
      resolve(this._backend);
    }
    try { this.node.port.postMessage({ type: 'destroy' }); } catch { /* ignore */ }
    try { this.node.disconnect(); } catch { /* ignore */ }
    try { this.node.port.close(); } catch { /* ignore */ }
  }
}
