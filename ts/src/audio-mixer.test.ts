import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AudioMixer, scheduleGainRamp } from './audio-mixer';
import type { AudioEffect } from './audio-types';

function mockAudioParam(initial = 1, opts?: { linear?: boolean; exponential?: boolean; cancelAndHold?: boolean }) {
  const param: Record<string, unknown> = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => { param.value = v; }),
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn((target: number) => { param.value = target; }),
  };
  if (opts?.linear !== false) {
    param.linearRampToValueAtTime = vi.fn((target: number) => { param.value = target; });
  }
  if (opts?.exponential !== false) {
    param.exponentialRampToValueAtTime = vi.fn((target: number) => {
      if (target <= 0) throw new RangeError('exponential ramp target must be > 0');
      param.value = target;
    });
  }
  if (opts?.cancelAndHold) {
    param.cancelAndHoldAtTime = vi.fn();
  }
  return param as unknown as AudioParam & {
    setValueAtTime: ReturnType<typeof vi.fn>;
    cancelScheduledValues: ReturnType<typeof vi.fn>;
    setTargetAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime?: ReturnType<typeof vi.fn>;
    exponentialRampToValueAtTime?: ReturnType<typeof vi.fn>;
    cancelAndHoldAtTime?: ReturnType<typeof vi.fn>;
  };
}

function mockGainNode() {
  const node = {
    gain: mockAudioParam(1),
    connections: [] as unknown[],
    connect: vi.fn(function (dest: unknown) {
      node.connections.push(dest);
      return dest;
    }),
    disconnect: vi.fn(function (dest?: unknown) {
      if (dest === undefined) node.connections.length = 0;
      else node.connections = node.connections.filter((c) => c !== dest);
    }),
  };
  return node;
}

function mockAudioContext() {
  const gains: ReturnType<typeof mockGainNode>[] = [];
  return {
    currentTime: 10,
    destination: { kind: 'destination' } as unknown as AudioDestinationNode,
    gains,
    createGain: vi.fn(() => {
      const g = mockGainNode();
      gains.push(g);
      return g;
    }),
  } as unknown as AudioContext & { gains: ReturnType<typeof mockGainNode>[] };
}

function mockEffect(id: string): AudioEffect & {
  inputNode: ReturnType<typeof mockGainNode>;
  outputNode: ReturnType<typeof mockGainNode>;
  destroySpy: ReturnType<typeof vi.fn>;
  bypassSpy: ReturnType<typeof vi.fn>;
} {
  const inputNode = mockGainNode();
  const outputNode = mockGainNode();
  let bypassed = false;
  const destroySpy = vi.fn();
  const bypassSpy = vi.fn((b: boolean) => { bypassed = b; });
  return {
    id,
    kind: 'custom',
    input: inputNode as unknown as AudioNode,
    output: outputNode as unknown as AudioNode,
    inputNode,
    outputNode,
    get bypass() { return bypassed; },
    setBypass: bypassSpy,
    destroy: destroySpy,
    destroySpy,
    bypassSpy,
  };
}

describe('scheduleGainRamp', () => {
  it('sets value immediately when duration <= 0 or non-finite', () => {
    const p = mockAudioParam(0.8);
    scheduleGainRamp(p, 0.2, 0, 5, 'linear');
    expect(p.setValueAtTime).toHaveBeenCalledWith(0.2, 5);
    expect(p.value).toBe(0.2);

    scheduleGainRamp(p, 0.9, Number.NaN, 6, 'smooth');
    expect(p.setValueAtTime).toHaveBeenCalledWith(0.9, 6);
    expect(p.value).toBe(0.9);
  });

  it('uses cancelAndHoldAtTime when available', () => {
    const p = mockAudioParam(0.5, { cancelAndHold: true });
    scheduleGainRamp(p, 1, 0.5, 2, 'linear');
    expect(p.cancelAndHoldAtTime).toHaveBeenCalledWith(2);
    expect(p.linearRampToValueAtTime).toHaveBeenCalledWith(1, 2.5);
  });

  it('clamps exponential ramp start/target > 0 and snaps exact 0 at end', () => {
    const p = mockAudioParam(0);
    scheduleGainRamp(p, 0, 0.4, 1, 'exponential');
    expect(p.setValueAtTime).toHaveBeenCalledWith(1e-4, 1);
    expect(p.exponentialRampToValueAtTime).toHaveBeenCalledWith(1e-4, 1.4);
    expect(p.setValueAtTime).toHaveBeenCalledWith(0, 1.4);
  });

  it('uses setTargetAtTime for smooth curve with tau = duration/3', () => {
    const p = mockAudioParam(0.2);
    scheduleGainRamp(p, 0.9, 0.6, 3, 'smooth');
    expect(p.setTargetAtTime).toHaveBeenCalledWith(0.9, 3, expect.closeTo(0.2, 5));
  });

  it('falls back cleanly when linear/exponential methods are absent on minimal mocks', () => {
    const p = mockAudioParam(0.1, { linear: false, exponential: false });
    scheduleGainRamp(p, 0.7, 0.3, 2, 'linear');
    expect(p.setTargetAtTime).toHaveBeenCalled();
    expect(p.value).toBe(0.7);

    scheduleGainRamp(p, 0.2, 0.3, 3, 'exponential');
    expect(p.value).toBe(0.2);
  });
});

describe('AudioMixer hierarchy and lazy nodes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates only the single master GainNode eagerly (preserves existing createGain call indices)', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    expect(ctx.createGain).toHaveBeenCalledTimes(1);
    expect(mixer.getMasterGain()).toBe(ctx.gains[0]);
    expect(ctx.gains[0].connections).toContain(ctx.destination);
    expect(mixer.listBuses()).toEqual(['master', 'music', 'sfx', 'ui']);
    expect(mixer.hasBus('music')).toBe(true);
    expect(mixer.hasBus('nonexistent')).toBe(false);
    mixer.destroy();
  });

  it('creates child bus GainNodes lazily on first access and routes to parent', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    const sfxNode = mixer.getBusInputNode('sfx');
    expect(ctx.createGain).toHaveBeenCalledTimes(2);
    expect(ctx.gains[1].connections).toContain(ctx.gains[0]);
    expect(sfxNode).toBe(ctx.gains[1]);

    // Second call reuses existing node
    expect(mixer.getBusInputNode('sfx')).toBe(sfxNode);
    expect(ctx.createGain).toHaveBeenCalledTimes(2);
    mixer.destroy();
  });

  it('supports arbitrary nested bus hierarchy and effective volume multiplication', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    mixer.createBus('sfx/weapons', { parent: 'sfx', volume: 0.5 });
    mixer.createBus('sfx/weapons/lasers', { parent: 'sfx/weapons', volume: 0.5 });
    mixer.setBusVolume('master', 0.8);
    mixer.setBusVolume('sfx', 0.5);

    expect(mixer.getEffectiveBusVolume('sfx/weapons/lasers')).toBeCloseTo(0.8 * 0.5 * 0.5 * 0.5, 6);
    expect(mixer.isDescendantOrSelf('sfx/weapons/lasers', 'sfx')).toBe(true);
    expect(mixer.isDescendantOrSelf('sfx/weapons/lasers', 'music')).toBe(false);
    expect(mixer.isDescendantOrSelf('sfx', 'sfx')).toBe(true);
    mixer.destroy();
  });

  it('validates createBus / removeBus invariants', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    expect(() => mixer.createBus('')).toThrow();
    expect(() => mixer.createBus('master')).toThrow();
    expect(() => mixer.createBus('sfx')).toThrow();
    expect(() => mixer.createBus('orphan', { parent: 'missing' })).toThrow();

    expect(() => mixer.removeBus('master')).toThrow();
    expect(() => mixer.removeBus('music')).toThrow();
    expect(() => mixer.removeBus('sfx')).toThrow();
    expect(() => mixer.removeBus('ui')).toThrow();
    mixer.destroy();
  });

  it('reparents child buses and reconnects active upstream sources when removing a custom bus', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    mixer.createBus('group', { parent: 'sfx' });
    mixer.createBus('child', { parent: 'group' });
    const src = mockGainNode();
    mixer.connectSourceToBus(src as unknown as AudioNode, 'group');
    const fx = mockEffect('eq');
    mixer.addEffect('group', fx);

    mixer.removeBus('group');
    expect(mixer.hasBus('group')).toBe(false);
    expect(mixer.getBusState('child')?.parent).toBe('sfx');
    expect(fx.destroySpy).toHaveBeenCalledTimes(1);
    expect(src.connections).toContain(mixer.getBusInputNode('sfx'));
    mixer.destroy();
  });

  it('applies tree-aware mute and solo semantics', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    mixer.createBus('sfx/weapons', { parent: 'sfx', volume: 1 });
    mixer.createBus('sfx/footsteps', { parent: 'sfx', volume: 1 });
    mixer.setBusVolume('music', 1);
    mixer.setBusVolume('ui', 1);

    // Soloing sfx/weapons keeps ancestor sfx & master unmuted, mutes siblings and unrelated buses
    mixer.soloBus('sfx/weapons', true);
    expect(mixer.getEffectiveBusVolume('master')).toBe(1);
    expect(mixer.getEffectiveBusVolume('sfx')).toBe(1);
    expect(mixer.getEffectiveBusVolume('sfx/weapons')).toBe(1);
    expect(mixer.getEffectiveBusVolume('sfx/footsteps')).toBe(0);
    expect(mixer.getEffectiveBusVolume('music')).toBe(0);
    expect(mixer.getEffectiveBusVolume('ui')).toBe(0);

    // Descendants of a soloed bus also stay audible unless explicitly muted
    mixer.createBus('sfx/weapons/rifle', { parent: 'sfx/weapons', volume: 1 });
    expect(mixer.getEffectiveBusVolume('sfx/weapons/rifle')).toBe(1);
    mixer.muteBus('sfx/weapons/rifle');
    expect(mixer.getEffectiveBusVolume('sfx/weapons/rifle')).toBe(0);

    // Unsoloing restores siblings and music (explicit mute on rifle stays)
    mixer.soloBus('sfx/weapons', false);
    expect(mixer.getEffectiveBusVolume('music')).toBe(1);
    expect(mixer.getEffectiveBusVolume('sfx/footsteps')).toBe(1);
    expect(mixer.getEffectiveBusVolume('sfx/weapons/rifle')).toBe(0);
    mixer.destroy();
  });

  it('supports cancellable fadeBus and cleans up timers on destroy', async () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    const p1 = mixer.fadeBus('music', 0.2, 0.5, 'linear');
    const p2 = mixer.fadeBus('music', 0.9, 0.2, 'linear');
    expect(mixer.getBusVolume('music')).toBeCloseTo(0.9, 5);

    vi.advanceTimersByTime(250);
    await Promise.all([p1, p2]);
    expect(mixer.getBusVolume('music')).toBeCloseTo(0.9, 5);

    // Destroying during a fade must not leak or throw
    const p3 = mixer.fadeBus('sfx', 0.1, 1.0, 'smooth');
    mixer.destroy();
    await p3;
  });

  it('hot-plugs multiple DSP effects onto a bus with already-connected sources', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    const src = mockGainNode();
    mixer.connectSourceToBus(src as unknown as AudioNode, 'sfx');
    const sfxOut = mixer.getBusInputNode('sfx') as unknown as ReturnType<typeof mockGainNode>;
    expect(src.connections).toContain(sfxOut);

    const fx1 = mockEffect('fx1');
    const fx2 = mockEffect('fx2');
    mixer.addEffect('sfx', fx1);
    const fxInput = mixer.getBusInputNode('sfx') as unknown as ReturnType<typeof mockGainNode>;
    expect(fxInput).not.toBe(sfxOut);
    expect(src.connections).toContain(fxInput);
    expect(fxInput.connections).toContain(fx1.inputNode);
    expect(fx1.outputNode.connections).toContain(sfxOut);

    mixer.addEffect('sfx', fx2);
    expect(fxInput.connections).toContain(fx1.inputNode);
    expect(fx1.outputNode.connections).toContain(fx2.inputNode);
    expect(fx2.outputNode.connections).toContain(sfxOut);

    expect(mixer.getEffects('sfx').map((e) => e.id)).toEqual(['fx1', 'fx2']);
    expect(mixer.getBusState('sfx')?.effectCount).toBe(2);

    // Removing fx1 reconnects fxInput -> fx2 -> sfxOut
    mixer.removeEffect('sfx', 'fx1');
    expect(fx1.destroySpy).toHaveBeenCalledTimes(1);
    expect(fxInput.connections).toContain(fx2.inputNode);
    expect(fx2.outputNode.connections).toContain(sfxOut);

    // Clearing restores direct fxInput -> sfxOut
    mixer.clearEffects('sfx');
    expect(fx2.destroySpy).toHaveBeenCalledTimes(1);
    expect(fxInput.connections).toContain(sfxOut);
    mixer.destroy();
  });

  it('stores per-bus voice policy', () => {
    const ctx = mockAudioContext();
    const mixer = new AudioMixer(ctx);
    mixer.setBusMaxVoices('sfx', 8, 'quietest');
    expect(mixer.getBusPolicy('sfx')).toEqual({ maxVoices: 8, stealPolicy: 'quietest' });
    expect(mixer.getBusState('sfx', 3)?.activeCount).toBe(3);
    mixer.destroy();
  });
});
