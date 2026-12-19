import type { AudioEffect } from './audio-types';

let nextEffectId = 0;

function makeEffectId(prefix: string, explicit?: string): string {
  return explicit && explicit.trim().length > 0 ? explicit : `${prefix}-${++nextEffectId}`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function setParamSmooth(
  param: AudioParam,
  value: number,
  now: number,
  rampSec = 0,
): void {
  if (!Number.isFinite(value)) return;
  if (Number.isFinite(rampSec) && rampSec > 0 && typeof param.setTargetAtTime === 'function') {
    param.setTargetAtTime(value, now, Math.max(1e-4, rampSec / 3));
  } else {
    param.setValueAtTime?.(value, now);
  }
  param.value = value;
}

function safeDisconnect(node: AudioNode): void {
  try { node.disconnect(); } catch { /* already disconnected */ }
}

/** Deterministic Mulberry32 PRNG for reproducible procedural impulse responses. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ProceduralReverbOptions {
  /** Tail duration in seconds. Default: `2.0`. */
  duration?: number;
  /** Decay exponent (higher = faster decay). Default: `2.5`. */
  decay?: number;
  /** Reverse the impulse envelope for swell effects. Default: `false`. */
  reverse?: boolean;
  /** Stereo decorrelation width in `[0, 1]` (`0` = mono). Default: `1.0`. */
  stereoWidth?: number;
  /** PRNG seed for deterministic output. Default: `0x5EED1234`. */
  seed?: number;
}

/**
 * Generate a deterministic stereo reverb impulse response `AudioBuffer`
 * suitable for `ConvolverNode`.
 */
export function generateImpulseResponse(
  ctx: BaseAudioContext,
  opts?: ProceduralReverbOptions,
): AudioBuffer {
  const duration = Math.max(0.001, Number.isFinite(opts?.duration) ? opts!.duration! : 2.0);
  const decay = Math.max(0.1, Number.isFinite(opts?.decay) ? opts!.decay! : 2.5);
  const reverse = Boolean(opts?.reverse);
  const width = clamp01(opts?.stereoWidth ?? 1.0);
  const seed = opts?.seed ?? 0x5EED1234;

  const sampleRate = ctx.sampleRate || 48000;
  const length = Math.max(1, Math.floor(sampleRate * duration));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  const chL = buffer.getChannelData(0);
  const chR = buffer.getChannelData(1);

  const randL = mulberry32(seed);
  const randR = mulberry32(seed ^ 0x9E3779B9);
  const fadeSamples = Math.min(Math.floor(length * 0.02), Math.floor(sampleRate * 0.005));

  for (let i = 0; i < length; i++) {
    const progress = length > 1 ? i / (length - 1) : 0;
    const t = reverse ? 1 - progress : progress;
    const env = Math.pow(Math.max(0, 1 - t), decay);
    const fadeIn = fadeSamples > 0 && i < fadeSamples ? i / fadeSamples : 1;
    const nL = randL() * 2 - 1;
    const nR = randR() * 2 - 1;
    const side = nL * (1 - width) + nR * width;
    const gain = env * fadeIn;
    chL[i] = nL * gain;
    chR[i] = side * gain;
  }

  return buffer;
}

export interface BiquadFilterOptions {
  id?: string;
  type?: BiquadFilterType;
  frequency?: number;
  Q?: number;
  gain?: number;
  detune?: number;
  wet?: number;
}

export class BiquadFilterEffect implements AudioEffect {
  readonly id: string;
  readonly kind = 'biquad' as const;
  readonly input: GainNode;
  readonly output: GainNode;
  readonly node: BiquadFilterNode;
  private readonly ctx: AudioContext;
  private readonly wetGain: GainNode;
  private readonly dryGain: GainNode;
  private _wet: number;
  private _bypass = false;
  private destroyed = false;

  constructor(ctx: AudioContext, opts?: BiquadFilterOptions) {
    this.ctx = ctx;
    this.id = makeEffectId('biquad', opts?.id);
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.dryGain = ctx.createGain();
    this.node = ctx.createBiquadFilter();

    this._wet = clamp01(opts?.wet ?? 1);
    this.node.type = opts?.type ?? 'lowpass';
    if (opts?.frequency !== undefined) this.node.frequency.value = opts.frequency;
    if (opts?.Q !== undefined) this.node.Q.value = opts.Q;
    if (opts?.gain !== undefined) this.node.gain.value = opts.gain;
    if (opts?.detune !== undefined) this.node.detune.value = opts.detune;

    this.input.connect(this.node);
    this.node.connect(this.wetGain);
    this.wetGain.connect(this.output);

    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);
    this.applyMix();
  }

  get bypass(): boolean {
    return this._bypass;
  }

  setParams(
    partial: Partial<Pick<BiquadFilterOptions, 'type' | 'frequency' | 'Q' | 'gain' | 'detune'>>,
    rampSec = 0,
  ): void {
    const now = this.ctx.currentTime;
    if (partial.type !== undefined) this.node.type = partial.type;
    if (partial.frequency !== undefined) setParamSmooth(this.node.frequency, partial.frequency, now, rampSec);
    if (partial.Q !== undefined) setParamSmooth(this.node.Q, partial.Q, now, rampSec);
    if (partial.gain !== undefined) setParamSmooth(this.node.gain, partial.gain, now, rampSec);
    if (partial.detune !== undefined) setParamSmooth(this.node.detune, partial.detune, now, rampSec);
  }

  setWet(wet: number): void {
    this._wet = clamp01(wet);
    this.applyMix();
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.applyMix();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    safeDisconnect(this.input);
    safeDisconnect(this.node);
    safeDisconnect(this.wetGain);
    safeDisconnect(this.dryGain);
    safeDisconnect(this.output);
  }

  private applyMix(): void {
    const now = this.ctx.currentTime;
    const wet = this._bypass ? 0 : this._wet;
    const dry = this._bypass ? 1 : 1 - this._wet;
    setParamSmooth(this.wetGain.gain, wet, now);
    setParamSmooth(this.dryGain.gain, dry, now);
  }
}

export interface ConvolverOptions {
  id?: string;
  buffer?: AudioBuffer | null;
  reverb?: ProceduralReverbOptions;
  normalize?: boolean;
  wet?: number;
  dry?: number;
}

export class ConvolverEffect implements AudioEffect {
  readonly id: string;
  readonly kind = 'convolver' as const;
  readonly input: GainNode;
  readonly output: GainNode;
  readonly node: ConvolverNode;
  private readonly ctx: AudioContext;
  private readonly wetGain: GainNode;
  private readonly dryGain: GainNode;
  private _wet: number;
  private _dry: number;
  private _bypass = false;
  private destroyed = false;

  constructor(ctx: AudioContext, opts?: ConvolverOptions) {
    this.ctx = ctx;
    this.id = makeEffectId('convolver', opts?.id);
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.dryGain = ctx.createGain();
    this.node = ctx.createConvolver();

    this.node.normalize = opts?.normalize ?? true;
    if (opts?.buffer !== undefined) {
      this.node.buffer = opts.buffer;
    } else if (opts?.reverb) {
      this.node.buffer = generateImpulseResponse(ctx, opts.reverb);
    }

    this._wet = clamp01(opts?.wet ?? 0.35);
    this._dry = clamp01(opts?.dry ?? 1.0);

    this.input.connect(this.node);
    this.node.connect(this.wetGain);
    this.wetGain.connect(this.output);

    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);
    this.applyMix();
  }

  get bypass(): boolean {
    return this._bypass;
  }

  setBuffer(buffer: AudioBuffer | null): void {
    this.node.buffer = buffer;
  }

  setProceduralReverb(opts?: ProceduralReverbOptions): void {
    this.node.buffer = generateImpulseResponse(this.ctx, opts);
  }

  setWet(wet: number): void {
    this._wet = clamp01(wet);
    this.applyMix();
  }

  setDry(dry: number): void {
    this._dry = clamp01(dry);
    this.applyMix();
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.applyMix();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    safeDisconnect(this.input);
    safeDisconnect(this.node);
    safeDisconnect(this.wetGain);
    safeDisconnect(this.dryGain);
    safeDisconnect(this.output);
  }

  private applyMix(): void {
    const now = this.ctx.currentTime;
    const wet = this._bypass ? 0 : this._wet;
    const dry = this._bypass ? 1 : this._dry;
    setParamSmooth(this.wetGain.gain, wet, now);
    setParamSmooth(this.dryGain.gain, dry, now);
  }
}

export interface CompressorOptions {
  id?: string;
  threshold?: number;
  knee?: number;
  ratio?: number;
  attack?: number;
  release?: number;
  makeupGain?: number;
}

export class DynamicsCompressorEffect implements AudioEffect {
  readonly id: string;
  readonly kind = 'compressor' as const;
  readonly input: GainNode;
  readonly output: GainNode;
  readonly node: DynamicsCompressorNode;
  private readonly ctx: AudioContext;
  private readonly wetGain: GainNode;
  private readonly dryGain: GainNode;
  private _makeupGain: number;
  private _bypass = false;
  private destroyed = false;

  constructor(ctx: AudioContext, opts?: CompressorOptions) {
    this.ctx = ctx;
    this.id = makeEffectId('compressor', opts?.id);
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.dryGain = ctx.createGain();
    this.node = ctx.createDynamicsCompressor();

    if (opts?.threshold !== undefined) this.node.threshold.value = opts.threshold;
    if (opts?.knee !== undefined) this.node.knee.value = opts.knee;
    if (opts?.ratio !== undefined) this.node.ratio.value = opts.ratio;
    if (opts?.attack !== undefined) this.node.attack.value = opts.attack;
    if (opts?.release !== undefined) this.node.release.value = opts.release;
    this._makeupGain = opts?.makeupGain !== undefined && Number.isFinite(opts.makeupGain)
      ? Math.max(0, opts.makeupGain)
      : 1;

    this.input.connect(this.node);
    this.node.connect(this.wetGain);
    this.wetGain.connect(this.output);

    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);
    this.applyMix();
  }

  get bypass(): boolean {
    return this._bypass;
  }

  setParams(partial: Omit<CompressorOptions, 'id'>, rampSec = 0): void {
    const now = this.ctx.currentTime;
    if (partial.threshold !== undefined) setParamSmooth(this.node.threshold, partial.threshold, now, rampSec);
    if (partial.knee !== undefined) setParamSmooth(this.node.knee, partial.knee, now, rampSec);
    if (partial.ratio !== undefined) setParamSmooth(this.node.ratio, partial.ratio, now, rampSec);
    if (partial.attack !== undefined) setParamSmooth(this.node.attack, partial.attack, now, rampSec);
    if (partial.release !== undefined) setParamSmooth(this.node.release, partial.release, now, rampSec);
    if (partial.makeupGain !== undefined && Number.isFinite(partial.makeupGain)) {
      this._makeupGain = Math.max(0, partial.makeupGain);
      this.applyMix();
    }
  }

  /** Current compressor gain reduction in dB (0 when idle, negative when compressing). */
  getReduction(): number {
    const r = this.node.reduction;
    return Number.isFinite(r) ? r : 0;
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.applyMix();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    safeDisconnect(this.input);
    safeDisconnect(this.node);
    safeDisconnect(this.wetGain);
    safeDisconnect(this.dryGain);
    safeDisconnect(this.output);
  }

  private applyMix(): void {
    const now = this.ctx.currentTime;
    const wet = this._bypass ? 0 : this._makeupGain;
    const dry = this._bypass ? 1 : 0;
    setParamSmooth(this.wetGain.gain, wet, now);
    setParamSmooth(this.dryGain.gain, dry, now);
  }
}

export interface CustomNodeEffectOptions {
  id?: string;
  wet?: number;
  dry?: number;
}

export type CustomAudioNodePair = AudioNode | { readonly input: AudioNode; readonly output: AudioNode };

export class CustomNodeEffect implements AudioEffect {
  readonly id: string;
  readonly kind = 'custom' as const;
  readonly input: GainNode;
  readonly output: GainNode;
  private readonly ctx: AudioContext;
  private readonly innerIn: AudioNode;
  private readonly innerOut: AudioNode;
  private readonly wetGain: GainNode;
  private readonly dryGain: GainNode;
  private _wet: number;
  private _dry: number;
  private _bypass = false;
  private destroyed = false;

  constructor(ctx: AudioContext, target: CustomAudioNodePair, opts?: CustomNodeEffectOptions) {
    this.ctx = ctx;
    this.id = makeEffectId('custom', opts?.id);
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.dryGain = ctx.createGain();

    if ('input' in target && 'output' in target) {
      this.innerIn = target.input;
      this.innerOut = target.output;
    } else {
      this.innerIn = target;
      this.innerOut = target;
    }

    this._wet = clamp01(opts?.wet ?? 1);
    this._dry = clamp01(opts?.dry ?? 1 - this._wet);

    this.input.connect(this.innerIn);
    this.innerOut.connect(this.wetGain);
    this.wetGain.connect(this.output);

    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);
    this.applyMix();
  }

  get bypass(): boolean {
    return this._bypass;
  }

  setWet(wet: number): void {
    this._wet = clamp01(wet);
    this.applyMix();
  }

  setDry(dry: number): void {
    this._dry = clamp01(dry);
    this.applyMix();
  }

  setBypass(bypass: boolean): void {
    this._bypass = bypass;
    this.applyMix();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    safeDisconnect(this.input);
    safeDisconnect(this.innerOut);
    safeDisconnect(this.wetGain);
    safeDisconnect(this.dryGain);
    safeDisconnect(this.output);
  }

  private applyMix(): void {
    const now = this.ctx.currentTime;
    const wet = this._bypass ? 0 : this._wet;
    const dry = this._bypass ? 1 : this._dry;
    setParamSmooth(this.wetGain.gain, wet, now);
    setParamSmooth(this.dryGain.gain, dry, now);
  }
}
