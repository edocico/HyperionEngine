import {
  BUILT_IN_BUSES,
  type AudioBusName,
  type AudioBusOptions,
  type AudioBusState,
  type AudioEffect,
  type FadeCurve,
  type VoiceStealPolicy,
} from './audio-types';

const EXP_FLOOR = 1e-4;
const BUILT_IN_SET = new Set<string>(BUILT_IN_BUSES);

interface BusEntry {
  readonly name: string;
  parent: string | null;
  volume: number;
  muted: boolean;
  solo: boolean;
  maxVoices: number | null;
  stealPolicy: VoiceStealPolicy;
  outputGain: GainNode | null;
  fxInput: GainNode | null;
  effects: AudioEffect[];
  upstreamSources: Set<AudioNode>;
  fadeToken: number;
  fadeTimer: ReturnType<typeof setTimeout> | null;
  fadeResolve: (() => void) | null;
}

/**
 * Clamp a gain value into `[0, 1]`, mapping non-finite values to `0`.
 */
function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Schedule a click-free gain automation ramp on an `AudioParam`.
 * Safely handles `exponential` ramps to/from zero and falls back cleanly on
 * minimal `AudioParam` mocks used in unit tests.
 */
export function scheduleGainRamp(
  param: AudioParam,
  target: number,
  durationSec: number,
  now: number,
  curve: FadeCurve = 'smooth',
): void {
  const safeTarget = Number.isFinite(target) ? Math.max(0, target) : 0;
  const safeNow = Number.isFinite(now) ? now : 0;
  const maybeHold = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (typeof maybeHold.cancelAndHoldAtTime === 'function') {
    maybeHold.cancelAndHoldAtTime(safeNow);
  } else {
    param.cancelScheduledValues?.(safeNow);
  }

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    param.setValueAtTime?.(safeTarget, safeNow);
    param.value = safeTarget;
    return;
  }

  const endTime = safeNow + durationSec;

  if (curve === 'linear') {
    param.setValueAtTime?.(param.value, safeNow);
    if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(safeTarget, endTime);
    } else if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(safeTarget, safeNow, Math.max(1e-4, durationSec / 3));
    } else {
      param.value = safeTarget;
    }
    return;
  }

  if (curve === 'exponential') {
    const startVal = Math.max(EXP_FLOOR, Number.isFinite(param.value) ? param.value : EXP_FLOOR);
    const expTarget = Math.max(EXP_FLOOR, safeTarget);
    param.setValueAtTime?.(startVal, safeNow);
    if (typeof param.exponentialRampToValueAtTime === 'function') {
      param.exponentialRampToValueAtTime(expTarget, endTime);
    } else if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(safeTarget, safeNow, Math.max(1e-4, durationSec / 3));
    } else {
      param.value = safeTarget;
    }
    if (safeTarget === 0) {
      param.setValueAtTime?.(0, endTime);
    }
    return;
  }

  // 'smooth' (exponential approach via setTargetAtTime)
  const tau = Math.max(1e-4, durationSec / 3);
  param.setValueAtTime?.(param.value, safeNow);
  if (typeof param.setTargetAtTime === 'function') {
    param.setTargetAtTime(safeTarget, safeNow, tau);
  } else {
    param.value = safeTarget;
  }
}

/**
 * Hierarchical Web Audio mixer with built-in `master`/`music`/`sfx`/`ui` buses,
 * custom sub-buses, tree-aware mute/solo, cancellable fades, per-bus voice
 * policies, and hot-pluggable DSP effect chains.
 *
 * Only the root `master` `GainNode` is created eagerly so that constructing a
 * `PlaybackEngine` invokes `ctx.createGain()` exactly once.
 */
export class AudioMixer {
  private readonly ctx: AudioContext;
  private readonly buses = new Map<string, BusEntry>();
  private readonly masterGain: GainNode;
  private destroyed = false;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.masterGain.connect(ctx.destination);

    this.buses.set('master', {
      name: 'master',
      parent: null,
      volume: 1,
      muted: false,
      solo: false,
      maxVoices: null,
      stealPolicy: 'oldest',
      outputGain: this.masterGain,
      fxInput: null,
      effects: [],
      upstreamSources: new Set(),
      fadeToken: 0,
      fadeTimer: null,
      fadeResolve: null,
    });

    for (const name of BUILT_IN_BUSES) {
      if (name === 'master') continue;
      this.buses.set(name, {
        name,
        parent: 'master',
        volume: 1,
        muted: false,
        solo: false,
        maxVoices: null,
        stealPolicy: 'oldest',
        outputGain: null,
        fxInput: null,
        effects: [],
        upstreamSources: new Set(),
        fadeToken: 0,
        fadeTimer: null,
        fadeResolve: null,
      });
    }
  }

  /** Root master gain node connected directly to `ctx.destination`. */
  getMasterGain(): GainNode {
    return this.masterGain;
  }

  hasBus(name: AudioBusName): boolean {
    return this.buses.has(name);
  }

  listBuses(): string[] {
    return [...this.buses.keys()];
  }

  createBus(name: AudioBusName, opts?: AudioBusOptions): void {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('Audio bus name cannot be empty.');
    }
    if (this.buses.has(trimmed)) {
      throw new Error(`Audio bus '${trimmed}' already exists.`);
    }
    const parent = opts?.parent ?? 'master';
    if (!this.buses.has(parent)) {
      throw new Error(`Parent audio bus '${parent}' does not exist.`);
    }
    const bus: BusEntry = {
      name: trimmed,
      parent,
      volume: clampVolume(opts?.volume ?? 1),
      muted: Boolean(opts?.muted),
      solo: false,
      maxVoices: opts?.maxVoices === undefined ? null : opts.maxVoices,
      stealPolicy: opts?.stealPolicy ?? 'oldest',
      outputGain: null,
      fxInput: null,
      effects: [],
      upstreamSources: new Set(),
      fadeToken: 0,
      fadeTimer: null,
      fadeResolve: null,
    };
    this.buses.set(trimmed, bus);
    this.applyEffectiveGains();
  }

  removeBus(name: AudioBusName): void {
    if (BUILT_IN_SET.has(name)) {
      throw new Error(`Cannot remove built-in audio bus '${name}'.`);
    }
    const bus = this.buses.get(name);
    if (!bus) return;

    this.cancelBusFade(bus);
    const parentName = bus.parent ?? 'master';
    const parentInput = this.getBusInputNode(parentName);

    // Reparent children to this bus's parent
    for (const candidate of this.buses.values()) {
      if (candidate.parent === name) {
        candidate.parent = parentName;
        if (candidate.outputGain) {
          this.safeDisconnect(candidate.outputGain);
          candidate.outputGain.connect(parentInput);
        }
      }
    }

    // Reconnect active upstream sources to the parent bus
    const parentEntry = this.buses.get(parentName)!;
    const oldInput = bus.fxInput ?? bus.outputGain;
    for (const src of bus.upstreamSources) {
      if (oldInput) this.safeDisconnect(src, oldInput);
      else this.safeDisconnect(src);
      src.connect(parentInput);
      parentEntry.upstreamSources.add(src);
    }
    bus.upstreamSources.clear();

    // Destroy attached DSP effects
    for (const fx of bus.effects) {
      this.safeDisconnect(fx.output);
      fx.destroy();
    }
    bus.effects.length = 0;

    if (bus.fxInput) this.safeDisconnect(bus.fxInput);
    if (bus.outputGain) this.safeDisconnect(bus.outputGain);

    this.buses.delete(name);
    this.applyEffectiveGains();
  }

  getBusState(name: AudioBusName, activeCount = 0): AudioBusState | null {
    const bus = this.buses.get(name);
    if (!bus) return null;
    return {
      name: bus.name,
      parent: bus.parent,
      volume: bus.volume,
      effectiveVolume: this.getEffectiveBusVolume(name),
      muted: bus.muted,
      solo: bus.solo,
      activeCount,
      maxVoices: bus.maxVoices,
      stealPolicy: bus.stealPolicy,
      effectCount: bus.effects.length,
    };
  }

  /** Lazily ensure and return the input `AudioNode` for the given bus. */
  getBusInputNode(name: AudioBusName): AudioNode {
    const bus = this.requireBus(name);
    const out = this.ensureBusOutputNode(bus);
    if (bus.fxInput) return bus.fxInput;
    return out;
  }

  connectSourceToBus(source: AudioNode, busName: AudioBusName): void {
    const bus = this.requireBus(busName);
    const input = this.getBusInputNode(busName);
    source.connect(input);
    bus.upstreamSources.add(source);
  }

  disconnectSourceFromBus(source: AudioNode, busName: AudioBusName): void {
    const bus = this.buses.get(busName);
    if (!bus) return;
    bus.upstreamSources.delete(source);
    const input = bus.fxInput ?? bus.outputGain;
    if (input) this.safeDisconnect(source, input);
    else this.safeDisconnect(source);
  }

  isDescendantOrSelf(busName: AudioBusName, ancestorName: AudioBusName): boolean {
    let cur = this.buses.get(busName);
    while (cur) {
      if (cur.name === ancestorName) return true;
      cur = cur.parent ? this.buses.get(cur.parent) : undefined;
    }
    return false;
  }

  setBusVolume(name: AudioBusName, volume: number): void {
    const bus = this.requireBus(name);
    this.cancelBusFade(bus);
    bus.volume = clampVolume(volume);
    this.applyEffectiveGains();
  }

  getBusVolume(name: AudioBusName): number {
    return this.buses.get(name)?.volume ?? 0;
  }

  muteBus(name: AudioBusName): void {
    this.setBusMuted(name, true);
  }

  unmuteBus(name: AudioBusName): void {
    this.setBusMuted(name, false);
  }

  setBusMuted(name: AudioBusName, muted: boolean): void {
    const bus = this.requireBus(name);
    bus.muted = muted;
    this.applyEffectiveGains();
  }

  isBusMuted(name: AudioBusName): boolean {
    return this.buses.get(name)?.muted ?? false;
  }

  soloBus(name: AudioBusName, enabled: boolean): void {
    const bus = this.requireBus(name);
    bus.solo = enabled;
    this.applyEffectiveGains();
  }

  isBusSolo(name: AudioBusName): boolean {
    return this.buses.get(name)?.solo ?? false;
  }

  /**
   * Effective gain multiplier for a bus including ancestor gains, mute, and
   * tree-aware solo state.
   */
  getEffectiveBusVolume(name: AudioBusName): number {
    const target = this.buses.get(name);
    if (!target) return 0;

    const soloBuses = this.getSoloBuses();
    let volume = 1;
    let cur: BusEntry | undefined = target;
    while (cur) {
      if (cur.muted) return 0;
      if (soloBuses.length > 0 && !this.isAllowedBySolo(cur.name, soloBuses)) {
        return 0;
      }
      volume *= cur.volume;
      cur = cur.parent ? this.buses.get(cur.parent) : undefined;
    }
    return volume;
  }

  /** Smoothly ramp a bus's volume and resolve when the fade completes or is cancelled. */
  fadeBus(
    name: AudioBusName,
    targetVolume: number,
    durationSec: number,
    curve: FadeCurve = 'smooth',
  ): Promise<void> {
    const bus = this.requireBus(name);
    this.cancelBusFade(bus);

    const clamped = clampVolume(targetVolume);
    bus.volume = clamped;
    const node = this.ensureBusOutputNode(bus);
    const soloBuses = this.getSoloBuses();
    const targetGain = this.computeLocalGain(bus, soloBuses);
    scheduleGainRamp(node.gain, targetGain, durationSec, this.ctx.currentTime, curve);
    this.applyEffectiveGainsForOtherBuses(bus.name, soloBuses);

    if (this.destroyed || !Number.isFinite(durationSec) || durationSec <= 0) {
      return Promise.resolve();
    }

    const token = ++bus.fadeToken;
    return new Promise<void>((resolve) => {
      bus.fadeResolve = resolve;
      bus.fadeTimer = setTimeout(() => {
        if (bus.fadeToken !== token) return;
        bus.fadeTimer = null;
        bus.fadeResolve = null;
        resolve();
      }, Math.max(0, Math.ceil(durationSec * 1000)));
    });
  }

  setBusMaxVoices(name: AudioBusName, maxVoices: number | null, stealPolicy?: VoiceStealPolicy): void {
    const bus = this.requireBus(name);
    if (maxVoices !== null && (!Number.isFinite(maxVoices) || maxVoices < 0)) {
      throw new RangeError(`maxVoices must be null or a finite number >= 0, got ${String(maxVoices)}`);
    }
    bus.maxVoices = maxVoices === null ? null : Math.floor(maxVoices);
    if (stealPolicy !== undefined) {
      bus.stealPolicy = stealPolicy;
    }
  }

  getBusPolicy(name: AudioBusName): { maxVoices: number | null; stealPolicy: VoiceStealPolicy } | null {
    const bus = this.buses.get(name);
    if (!bus) return null;
    return { maxVoices: bus.maxVoices, stealPolicy: bus.stealPolicy };
  }

  addEffect(busName: AudioBusName, effect: AudioEffect): AudioEffect {
    const bus = this.requireBus(busName);
    const out = this.ensureBusOutputNode(bus);
    if (!bus.fxInput) {
      const fxInput = this.ctx.createGain();
      bus.fxInput = fxInput;
      for (const src of bus.upstreamSources) {
        this.safeDisconnect(src, out);
        src.connect(fxInput);
      }
    }
    bus.effects.push(effect);
    this.rewireEffectChain(bus);
    return effect;
  }

  removeEffect(busName: AudioBusName, effectOrId: AudioEffect | string): boolean {
    const bus = this.buses.get(busName);
    if (!bus) return false;
    const idx = typeof effectOrId === 'string'
      ? bus.effects.findIndex((fx) => fx.id === effectOrId)
      : bus.effects.indexOf(effectOrId);
    if (idx === -1) return false;
    const [removed] = bus.effects.splice(idx, 1);
    this.safeDisconnect(removed.output);
    this.rewireEffectChain(bus);
    removed.destroy();
    return true;
  }

  clearEffects(busName: AudioBusName): void {
    const bus = this.buses.get(busName);
    if (!bus || bus.effects.length === 0) return;
    const removed = bus.effects.splice(0, bus.effects.length);
    for (const fx of removed) {
      this.safeDisconnect(fx.output);
    }
    this.rewireEffectChain(bus);
    for (const fx of removed) {
      fx.destroy();
    }
  }

  getEffects(busName: AudioBusName): readonly AudioEffect[] {
    const bus = this.buses.get(busName);
    return bus ? [...bus.effects] : [];
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const bus of this.buses.values()) {
      this.cancelBusFade(bus);
      for (const fx of bus.effects) {
        this.safeDisconnect(fx.output);
        fx.destroy();
      }
      bus.effects.length = 0;
      bus.upstreamSources.clear();
      if (bus.fxInput) this.safeDisconnect(bus.fxInput);
      if (bus.outputGain) this.safeDisconnect(bus.outputGain);
    }
  }

  private requireBus(name: AudioBusName): BusEntry {
    const bus = this.buses.get(name);
    if (!bus) {
      throw new Error(`Unknown audio bus '${name}'.`);
    }
    return bus;
  }

  private ensureBusOutputNode(bus: BusEntry): GainNode {
    if (bus.outputGain) return bus.outputGain;
    const gain = this.ctx.createGain();
    bus.outputGain = gain;
    const soloBuses = this.getSoloBuses();
    gain.gain.value = this.computeLocalGain(bus, soloBuses);
    if (bus.parent) {
      const parentInput = this.getBusInputNode(bus.parent);
      gain.connect(parentInput);
    } else {
      gain.connect(this.ctx.destination);
    }
    return gain;
  }

  private rewireEffectChain(bus: BusEntry): void {
    const fxInput = bus.fxInput;
    const out = this.ensureBusOutputNode(bus);
    if (!fxInput) return;
    this.safeDisconnect(fxInput);
    for (const fx of bus.effects) {
      this.safeDisconnect(fx.output);
    }
    if (bus.effects.length === 0) {
      fxInput.connect(out);
      return;
    }
    fxInput.connect(bus.effects[0].input);
    for (let i = 0; i < bus.effects.length - 1; i++) {
      bus.effects[i].output.connect(bus.effects[i + 1].input);
    }
    bus.effects[bus.effects.length - 1].output.connect(out);
  }

  private getSoloBuses(): BusEntry[] {
    const out: BusEntry[] = [];
    for (const bus of this.buses.values()) {
      if (bus.solo) out.push(bus);
    }
    return out;
  }

  private isAllowedBySolo(busName: string, soloBuses: readonly BusEntry[]): boolean {
    for (const s of soloBuses) {
      // Allow soloed bus itself, any descendant, and any ancestor (so audio can reach master)
      if (this.isDescendantOrSelf(busName, s.name) || this.isDescendantOrSelf(s.name, busName)) {
        return true;
      }
    }
    return false;
  }

  private computeLocalGain(bus: BusEntry, soloBuses: readonly BusEntry[]): number {
    if (bus.muted) return 0;
    if (soloBuses.length > 0 && !this.isAllowedBySolo(bus.name, soloBuses)) {
      return 0;
    }
    return bus.volume;
  }

  private applyEffectiveGains(): void {
    const soloBuses = this.getSoloBuses();
    for (const bus of this.buses.values()) {
      if (!bus.outputGain) continue;
      bus.outputGain.gain.value = this.computeLocalGain(bus, soloBuses);
    }
  }

  private applyEffectiveGainsForOtherBuses(skipName: string, soloBuses: readonly BusEntry[]): void {
    for (const bus of this.buses.values()) {
      if (bus.name === skipName || !bus.outputGain) continue;
      bus.outputGain.gain.value = this.computeLocalGain(bus, soloBuses);
    }
  }

  private cancelBusFade(bus: BusEntry): void {
    bus.fadeToken++;
    if (bus.fadeTimer !== null) {
      clearTimeout(bus.fadeTimer);
      bus.fadeTimer = null;
    }
    if (bus.fadeResolve) {
      const resolve = bus.fadeResolve;
      bus.fadeResolve = null;
      resolve();
    }
  }

  private safeDisconnect(node: AudioNode, dest?: AudioNode): void {
    try {
      if (dest !== undefined) node.disconnect(dest);
      else node.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}
