import { describe, expect, it, vi } from 'vitest';
import {
  GamepadManager,
  applyAxialDeadzone,
  applyRadialDeadzone,
  type GamepadLike,
} from './gamepad';
import { ActionMap } from './action-map';
import { InputManager } from './input-manager';

function makePad(overrides: Partial<GamepadLike> & { index?: number } = {}): GamepadLike {
  return {
    index: overrides.index ?? 0,
    id: overrides.id ?? 'Mock Pad',
    connected: overrides.connected ?? true,
    mapping: overrides.mapping ?? 'standard',
    buttons: overrides.buttons ?? Array.from({ length: 4 }, () => ({ pressed: false, value: 0 })),
    axes: overrides.axes ?? [0, 0, 0, 0],
    vibrationActuator: overrides.vibrationActuator ?? null,
  };
}

describe('C7.2 GamepadManager', () => {
  it('applies rescaled axial and radial deadzones', () => {
    expect(applyAxialDeadzone(0.1, 0.15)).toBe(0);
    expect(applyAxialDeadzone(-0.14, 0.15)).toBe(0);
    expect(applyAxialDeadzone(1, 0.2)).toBeCloseTo(1, 5);
    expect(applyAxialDeadzone(0.6, 0.2)).toBeCloseTo(0.5, 5);

    expect(applyRadialDeadzone(0.1, 0.1, 0.2)).toEqual({ x: 0, y: 0 });
    const full = applyRadialDeadzone(1, 0, 0.2);
    expect(full.x).toBeCloseTo(1, 5);
    expect(full.y).toBeCloseTo(0, 5);
    const diag = applyRadialDeadzone(1, 1, 0.2);
    expect(Math.hypot(diag.x, diag.y)).toBeCloseTo(1, 5);
  });

  it('tracks connect/disconnect, analog buttons, edge triggers, and haptics', async () => {
    const playEffect = vi.fn().mockResolvedValue('complete');
    let pads: Array<GamepadLike | null> = [
      makePad({
        index: 0,
        axes: [0.05, 0.05, 0, -1],
        buttons: [
          { pressed: true, value: 0.8 },
          { pressed: false, value: 0 },
        ],
        vibrationActuator: { playEffect },
      }),
    ];
    const gm = new GamepadManager({ deadzone: 0.15, getGamepads: () => pads });
    const onConn = vi.fn();
    const onDisc = vi.fn();
    gm.onConnect(onConn);
    gm.onDisconnect(onDisc);

    gm.poll();
    expect(onConn).toHaveBeenCalledTimes(1);
    expect(gm.connectedPads).toHaveLength(1);
    expect(gm.getStick(0, 'left')).toEqual({ x: 0, y: 0 }); // inside radial deadzone
    expect(gm.getStick(0, 'right').y).toBeCloseTo(-1, 5);
    expect(gm.isButtonDown(0, 0)).toBe(true);
    expect(gm.isButtonJustPressed(0, 0)).toBe(true);
    expect(gm.getButtonValue(0, 0)).toBeCloseTo(0.8, 5);

    const vibOk = await gm.vibrate(0, { durationMs: 120, weakMagnitude: 0.4, strongMagnitude: 0.9 });
    expect(vibOk).toBe(true);
    expect(playEffect).toHaveBeenCalledWith('dual-rumble', {
      startDelay: 0,
      duration: 120,
      weakMagnitude: 0.4,
      strongMagnitude: 0.9,
    });

    gm.resetFrame();
    expect(gm.isButtonJustPressed(0, 0)).toBe(false);
    expect(gm.isButtonDown(0, 0)).toBe(true);

    // Release button
    pads = [makePad({ index: 0, buttons: [{ pressed: false, value: 0 }, { pressed: false, value: 0 }] })];
    gm.poll();
    expect(gm.isButtonJustReleased(0, 0)).toBe(true);

    // Disconnect
    pads = [];
    gm.poll();
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(gm.connectedPads).toHaveLength(0);
  });
});

describe('C7.2 ActionMap', () => {
  it('respects context priority, consumption, runtime rebinding, and JSON round-trip', () => {
    const im = new InputManager();
    const am = new ActionMap(im);
    am.defineContext('gameplay', { priority: 10, consume: false });
    am.defineContext('ui', { priority: 100, consume: true, enabled: false });

    am.bindAction('gameplay', 'jump', [{ type: 'key', code: 'Space' }]);
    am.bindAction('ui', 'confirm', [{ type: 'key', code: 'Space' }]);

    im.handleKeyDown('Space');
    expect(am.isActionDown('jump')).toBe(true);
    expect(am.isActionDown('confirm')).toBe(false);

    // Push UI context: consumes Space so gameplay jump is blocked
    am.pushContext('ui');
    expect(am.activeContexts).toEqual(['ui', 'gameplay']);
    expect(am.isActionDown('confirm')).toBe(true);
    expect(am.isActionDown('jump')).toBe(false);

    // Pop UI context: gameplay resumes
    am.popContext('ui');
    expect(am.isActionDown('jump')).toBe(true);

    // Runtime rebind + export/import round-trip
    am.rebindAction('gameplay', 'jump', [{ type: 'key', code: 'KeyW' }]);
    const json = JSON.parse(JSON.stringify(am.exportBindings()));
    const am2 = new ActionMap(im);
    am2.importBindings(json);
    expect(am2.isActionDown('jump')).toBe(false);
    im.handleKeyDown('KeyW');
    expect(am2.isActionDown('jump')).toBe(true);
  });

  it('normalizes 2D virtual axes to unit circle and blends gamepad stick', () => {
    const im = new InputManager();
    im.actions.defineContext('gameplay', { priority: 10 });
    im.actions.bindAxis2D('gameplay', 'move', {
      left: [{ type: 'key', code: 'KeyA' }],
      right: [{ type: 'key', code: 'KeyD' }],
      up: [{ type: 'key', code: 'KeyW' }],
      down: [{ type: 'key', code: 'KeyS' }],
    });
    im.actions.bindAxis1D('gameplay', 'throttle', {
      positive: [{ type: 'key', code: 'ArrowUp' }],
      negative: [{ type: 'key', code: 'ArrowDown' }],
    });

    im.handleKeyDown('KeyD');
    im.handleKeyDown('KeyW');
    const v = im.actions.getAxis2D('move');
    expect(Math.hypot(v.x, v.y)).toBeCloseTo(1, 5);
    expect(v.x).toBeCloseTo(Math.SQRT1_2, 5);
    expect(v.y).toBeCloseTo(Math.SQRT1_2, 5);

    im.handleKeyDown('ArrowDown');
    expect(im.actions.getAxis('throttle')).toBe(-1);
  });

  it('buffers action presses within time window and consumes them once', () => {
    const im = new InputManager();
    im.actions.defineContext('gameplay', { priority: 10 });
    im.actions.bindAction('gameplay', 'jump', [{ type: 'key', code: 'Space' }]);

    im.handleKeyDown('Space');
    im.actions.update(1000);
    im.resetFrame();

    expect(im.actions.isActionJustPressed('jump')).toBe(false);
    expect(im.actions.isActionBuffered('jump', 150, 1100)).toBe(true);
    expect(im.actions.consumeBufferedAction('jump', 150, 1100)).toBe(true);
    expect(im.actions.consumeBufferedAction('jump', 150, 1100)).toBe(false);

    // Expired window
    im.handleKeyDown('Space');
    im.actions.update(2000);
    im.resetFrame();
    expect(im.actions.isActionBuffered('jump', 150, 2200)).toBe(false);
  });
});
