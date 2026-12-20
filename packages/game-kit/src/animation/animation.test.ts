import { describe, expect, it, vi } from 'vitest';
import { parseAseprite, parsePixiSpritesheet, parseTexturePacker } from '../parsers';
import {
  SpriteAnimator,
  AnimationStateMachine,
  clipsFromAtlas,
  clipFromFrameNames,
  clipFromGrid,
} from './index';

describe('SpriteAnimator', () => {
  it('converts Aseprite tags and Pixi animations into ready clips', () => {
    const ase = parseAseprite({
      frames: [
        { filename: 'f0', frame: { x: 0, y: 0, w: 16, h: 16 }, duration: 100 },
        { filename: 'f1', frame: { x: 16, y: 0, w: 16, h: 16 }, duration: 200 },
        { filename: 'f2', frame: { x: 32, y: 0, w: 16, h: 16 }, duration: 150 },
      ],
      meta: {
        size: { w: 64, h: 16 },
        frameTags: [
          { name: 'walk', from: 0, to: 1, direction: 'pingpong', repeat: '2' },
          { name: 'die', from: 2, to: 2, direction: 'forward', repeat: '1' },
        ],
      },
    });
    const aseClips = clipsFromAtlas(ase);
    expect(aseClips).toHaveLength(2);
    expect(aseClips[0].name).toBe('walk');
    expect(aseClips[0].mode).toBe('pingpong');
    expect(aseClips[0].repeat).toBe(2);
    expect(aseClips[0].frames).toHaveLength(2);
    expect(aseClips[0].frames[1].durationMs).toBe(200);
    expect(aseClips[1].mode).toBe('once');

    const pixi = parsePixiSpritesheet({
      frames: {
        a: { frame: { x: 0, y: 0, w: 8, h: 8 } },
        b: { frame: { x: 8, y: 0, w: 8, h: 8 } },
      },
      animations: { blink: ['a', 'b'] },
      meta: { size: { w: 16, h: 8 } },
    });
    const pixiClips = clipsFromAtlas(pixi, { defaultFps: 10 });
    expect(pixiClips).toHaveLength(1);
    expect(pixiClips[0].frames[0].durationMs).toBe(100);
  });

  it('plays loop, once, reverse, pingpong, and pingpong_reverse accurately', () => {
    const anim = new SpriteAnimator();
    anim.addClip(clipFromGrid('seq', 4, 1, [0, 1, 2], { durationMs: 100, mode: 'pingpong' }));
    const visited: number[] = [];
    anim.onFrame((idx) => visited.push(idx));

    anim.play('seq');
    expect(anim.frameIndex).toBe(0);
    for (let i = 0; i < 6; i++) anim.update(0.1);
    // 0 -> 1 -> 2 -> 1 -> 0 -> 1 -> 2
    expect(visited).toEqual([1, 2, 1, 0, 1, 2]);

    anim.addClip(clipFromGrid('rev', 3, 1, [0, 1, 2], { durationMs: 100, mode: 'reverse' }));
    const revVisited: number[] = [];
    anim.onFrame((idx) => revVisited.push(idx));
    anim.play('rev');
    expect(anim.frameIndex).toBe(2);
    anim.update(0.1);
    anim.update(0.1);
    anim.update(0.1);
    expect(revVisited).toEqual([1, 0, 2]);

    anim.addClip(clipFromGrid('ppr', 3, 1, [0, 1, 2], { durationMs: 100, mode: 'pingpong_reverse' }));
    const pprVisited: number[] = [];
    anim.onFrame((idx) => pprVisited.push(idx));
    anim.play('ppr');
    expect(anim.frameIndex).toBe(2);
    for (let i = 0; i < 4; i++) anim.update(0.1);
    expect(pprVisited).toEqual([1, 0, 1, 2]);
  });

  it('fires all intermediate frame events on large dt spikes and respects finite repeat', () => {
    const anim = new SpriteAnimator();
    anim.addClip({
      name: 'attack',
      mode: 'loop',
      repeat: 2,
      frames: [
        { uvRect: [0, 0, 0.5, 1], durationMs: 50, event: 'windup' },
        { uvRect: [0.5, 0, 1, 1], durationMs: 50, event: 'hit' },
      ],
    });
    const events: string[] = [];
    let loops = 0;
    let completed = 0;
    anim.onEvent((ev) => events.push(ev));
    anim.onLoop(() => loops++);
    anim.onComplete(() => completed++);

    anim.play('attack');
    // Jump past all 4 frame transitions (2 loops of 2 frames * 50ms = 200ms)
    anim.update(0.25);
    expect(events).toEqual(['hit', 'windup', 'hit']);
    expect(loops).toBe(1);
    expect(completed).toBe(1);
    expect(anim.finished).toBe(true);
    expect(anim.playing).toBe(false);
  });

  it('applies flipX, flipY, rotated TexturePacker compensation and trimOffset to entity', () => {
    const tp = parseTexturePacker({
      frames: {
        sword: {
          frame: { x: 0, y: 0, w: 16, h: 32 },
          rotated: true,
          trimmed: true,
          spriteSourceSize: { x: 4, y: 0, w: 16, h: 32 },
          sourceSize: { w: 24, h: 32 },
        },
      },
      meta: { size: { w: 64, h: 64 } },
    });
    const anim = new SpriteAnimator();
    anim.addClip(clipFromFrameNames(tp, 'draw', ['sword'], { durationMs: 100 }));
    anim.play('draw');

    const entity = {
      uvRect: vi.fn(),
      rotation: vi.fn(),
      scale: vi.fn(),
      position: vi.fn(),
    };
    anim.applyTo(entity, { flipX: true, flipY: false, baseRotation: 0.25, applyScale: true, pixelsPerUnit: 16 });
    const f = tp.frames.get('sword')!;
    expect(entity.uvRect).toHaveBeenCalledWith(f.uvRect[2], f.uvRect[1], f.uvRect[0], f.uvRect[3]);
    expect(entity.rotation).toHaveBeenCalledWith(0.25 - Math.PI / 2);
    // Swapped scale for rotated quad (h/ppu, w/ppu)
    expect(entity.scale).toHaveBeenCalledWith(2, 1);
  });
});

describe('AnimationStateMachine', () => {
  it('evaluates priority, wildcard transitions, exitTime, and auto-consumes triggers', () => {
    const anim = new SpriteAnimator();
    anim.addClips([
      clipFromGrid('idle', 4, 1, [0], { durationMs: 100 }),
      clipFromGrid('run', 4, 1, [1], { durationMs: 100 }),
      clipFromGrid('attack', 4, 1, [2, 3], { durationMs: 100, mode: 'once' }),
      clipFromGrid('hurt', 4, 1, [3], { durationMs: 100, mode: 'once' }),
    ]);

    const log: string[] = [];
    const sm = new AnimationStateMachine(anim);
    sm.addState({ name: 'idle', clip: 'idle', onEnter: () => log.push('+idle'), onExit: () => log.push('-idle') });
    sm.addState({ name: 'run', clip: 'run', onEnter: () => log.push('+run') });
    sm.addState({ name: 'attack', clip: 'attack', onEnter: () => log.push('+attack') });
    sm.addState({ name: 'hurt', clip: 'hurt', onEnter: () => log.push('+hurt') });

    sm.addTransition({
      from: 'idle',
      to: 'run',
      priority: 1,
      conditions: [{ param: 'speed', op: '>', value: 0.1 }],
    });
    sm.addTransition({
      from: 'idle',
      to: 'attack',
      priority: 5,
      conditions: [{ param: 'attack', op: 'trigger' }],
    });
    sm.addTransition({
      from: 'attack',
      to: 'idle',
      hasExitTime: true,
      exitTime: 0.99,
      conditions: [],
    });
    sm.addTransition({
      from: '*',
      to: 'hurt',
      priority: 100,
      conditions: [{ param: 'hit', op: 'trigger' }],
    });

    sm.setInitialState('idle');
    expect(sm.currentState).toBe('idle');

    // Both speed>0.1 and attack trigger active -> higher priority 'attack' wins
    sm.setNumber('speed', 5);
    sm.setTrigger('attack');
    sm.update(0.05);
    expect(sm.currentState).toBe('attack');
    expect(sm.getParam('attack')).toBe(false); // trigger auto-consumed

    // Not yet past exitTime
    sm.update(0.05);
    expect(sm.currentState).toBe('attack');

    // Advance past clip end (0.05 + 0.16 = 0.21s > 0.20s) -> exitTime transition fires back to idle
    sm.update(0.16);
    expect(sm.currentState).toBe('idle');

    // Wildcard hurt overrides any state
    sm.setTrigger('hit');
    sm.update(0.01);
    expect(sm.currentState).toBe('hurt');
    expect(log).toContain('-idle');
    expect(log).toContain('+attack');
    expect(log).toContain('+hurt');
  });
});
