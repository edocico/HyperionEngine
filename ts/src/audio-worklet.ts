import type { AudioEffect } from './audio-types';

export const HYPERION_DSP_PROCESSOR_NAME = 'hyperion-dsp-processor';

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
  /** Bypass flag (`0` = active, `1` = bypassed). Default: `0`. */
  bypass?: number;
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
}

/**
 * Pure TypeScript reference implementation of `HyperionDspProcessor`'s
 * per-sample stereo DSP math (for deterministic unit testing).
 */
export function processHyperionDspSample(
  input: readonly [number, number],
  state: HyperionDspSampleState,
  params: Required<HyperionDspParams>,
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

/**
 * Self-contained JavaScript source loaded into `AudioWorkletGlobalScope`.
 * Zero imports, zero runtime allocations inside `process()`.
 */
export const HYPERION_DSP_WORKLET_SOURCE = `
class HyperionDspProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'drive', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'downsample', defaultValue: 1, minValue: 1, maxValue: 32, automationRate: 'k-rate' },
      { name: 'stereoWidth', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'bypass', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this._holdL = 0;
    this._holdR = 0;
    this._counter = 0;
    this._meterEnabled = false;
    this._meterSamples = 0;
    this._meterInterval = 2048;
    this._peakL = 0;
    this._peakR = 0;
    this._sumSqL = 0;
    this._sumSqR = 0;
    this.port.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (msg && msg.type === 'meter') {
        this._meterEnabled = Boolean(msg.enabled);
        if (typeof msg.intervalMs === 'number' && msg.intervalMs > 0) {
          this._meterInterval = Math.max(128, Math.floor((sampleRate * msg.intervalMs) / 1000));
        }
        this._meterSamples = 0;
        this._peakL = 0;
        this._peakR = 0;
        this._sumSqL = 0;
        this._sumSqR = 0;
      }
    };
  }

  process(inputs, outputs, parameters) {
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

    const bypass = (parameters.bypass && parameters.bypass[0]) || 0;
    if (bypass >= 0.5) {
      for (let i = 0; i < len; i++) {
        outL[i] = inL[i];
        if (outR) outR[i] = inR ? inR[i] : inL[i];
      }
      return true;
    }

    const drive = (parameters.drive && parameters.drive[0]) || 0;
    const bits = (parameters.bits && parameters.bits[0]) || 16;
    const ds = Math.max(1, Math.min(32, Math.round((parameters.downsample && parameters.downsample[0]) || 1)));
    const width = parameters.stereoWidth ? parameters.stereoWidth[0] : 1;
    const k = 1 + drive * 9;
    const driveNorm = drive > 0 ? (Math.tanh(k) || 1) : 1;
    const levels = bits < 16 ? Math.pow(2, bits) : 0;

    for (let i = 0; i < len; i++) {
      let l = inL[i];
      let r = inR ? inR[i] : l;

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

      if (width !== 1) {
        const mid = (l + r) * 0.5;
        const side = (l - r) * 0.5 * width;
        l = mid + side;
        r = mid - side;
      }

      outL[i] = l;
      if (outR) outR[i] = r;

      if (this._meterEnabled) {
        const al = l < 0 ? -l : l;
        const ar = r < 0 ? -r : r;
        if (al > this._peakL) this._peakL = al;
        if (ar > this._peakR) this._peakR = ar;
        this._sumSqL += l * l;
        this._sumSqR += r * r;
        this._meterSamples++;
      }
    }

    if (this._meterEnabled && this._meterSamples >= this._meterInterval) {
      const n = this._meterSamples;
      this.port.postMessage({
        type: 'meter',
        peakL: this._peakL,
        peakR: this._peakR,
        rmsL: Math.sqrt(this._sumSqL / n),
        rmsR: Math.sqrt(this._sumSqR / n),
      });
      this._meterSamples = 0;
      this._peakL = 0;
      this._peakR = 0;
      this._sumSqL = 0;
      this._sumSqR = 0;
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
  private lastMeter: WorkletMeterData | null = null;
  private _bypass = false;
  private destroyed = false;

  constructor(ctx: AudioContext, opts?: HyperionDspParams & { id?: string }) {
    this.ctx = ctx;
    this.id = opts?.id && opts.id.trim().length > 0 ? opts.id : `worklet-${++nextWorkletId}`;
    this.node = new AudioWorkletNode(ctx, HYPERION_DSP_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.input = this.node;
    this.output = this.node;

    this.node.port.onmessage = (ev: MessageEvent) => {
      const data = ev?.data as { type?: string; peakL?: number; peakR?: number; rmsL?: number; rmsR?: number } | undefined;
      if (data?.type === 'meter') {
        const reading: WorkletMeterData = {
          peakL: data.peakL ?? 0,
          peakR: data.peakR ?? 0,
          rmsL: data.rmsL ?? 0,
          rmsR: data.rmsR ?? 0,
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

  get bypass(): boolean {
    return this._bypass;
  }

  setParams(params: HyperionDspParams, rampSec = 0): void {
    const now = this.ctx.currentTime;
    const setOne = (name: keyof HyperionDspParams, val: number | undefined): void => {
      if (val === undefined || !Number.isFinite(val)) return;
      const paramMap = this.node.parameters as unknown as { get?: (k: string) => AudioParam | undefined } | undefined;
      const param = paramMap?.get?.(name);
      if (!param) return;
      if (rampSec > 0 && typeof param.setTargetAtTime === 'function') {
        param.setTargetAtTime(val, now, Math.max(1e-4, rampSec / 3));
      } else {
        param.setValueAtTime?.(val, now);
      }
      param.value = val;
    };
    setOne('drive', params.drive);
    setOne('bits', params.bits);
    setOne('downsample', params.downsample);
    setOne('stereoWidth', params.stereoWidth);
    if (params.bypass !== undefined) {
      this._bypass = params.bypass >= 0.5;
      setOne('bypass', this._bypass ? 1 : 0);
    }
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.setParams({ bypass: bypass ? 1 : 0 });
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
    try { this.node.disconnect(); } catch { /* ignore */ }
    try { this.node.port.close(); } catch { /* ignore */ }
  }
}
