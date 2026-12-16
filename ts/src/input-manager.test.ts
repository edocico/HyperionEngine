import { describe, it, expect, vi } from 'vitest';
import { InputManager } from './input-manager';

describe('InputManager', () => {
  describe('keyboard state', () => {
    it('tracks key down state', () => {
      const im = new InputManager();
      im.handleKeyDown('KeyA');
      expect(im.isKeyDown('KeyA')).toBe(true);
    });

    it('tracks key up state', () => {
      const im = new InputManager();
      im.handleKeyDown('KeyA');
      im.handleKeyUp('KeyA');
      expect(im.isKeyDown('KeyA')).toBe(false);
    });

    it('returns false for unpressed keys', () => {
      const im = new InputManager();
      expect(im.isKeyDown('KeyZ')).toBe(false);
    });

    it('tracks multiple simultaneous keys', () => {
      const im = new InputManager();
      im.handleKeyDown('KeyA');
      im.handleKeyDown('KeyB');
      im.handleKeyDown('ShiftLeft');
      expect(im.isKeyDown('KeyA')).toBe(true);
      expect(im.isKeyDown('KeyB')).toBe(true);
      expect(im.isKeyDown('ShiftLeft')).toBe(true);

      im.handleKeyUp('KeyB');
      expect(im.isKeyDown('KeyA')).toBe(true);
      expect(im.isKeyDown('KeyB')).toBe(false);
      expect(im.isKeyDown('ShiftLeft')).toBe(true);
    });
  });

  describe('pointer tracking', () => {
    it('starts at (0, 0)', () => {
      const im = new InputManager();
      expect(im.pointerX).toBe(0);
      expect(im.pointerY).toBe(0);
    });

    it('tracks pointer position', () => {
      const im = new InputManager();
      im.handlePointerMove(100, 200);
      expect(im.pointerX).toBe(100);
      expect(im.pointerY).toBe(200);
    });

    it('tracks pointer button down', () => {
      const im = new InputManager();
      im.handlePointerDown(0, 50, 60);
      expect(im.isPointerDown(0)).toBe(true);
      expect(im.pointerX).toBe(50);
      expect(im.pointerY).toBe(60);
    });

    it('tracks pointer button up', () => {
      const im = new InputManager();
      im.handlePointerDown(0, 50, 60);
      im.handlePointerUp(0, 55, 65);
      expect(im.isPointerDown(0)).toBe(false);
      expect(im.pointerX).toBe(55);
      expect(im.pointerY).toBe(65);
    });

    it('tracks scroll delta', () => {
      const im = new InputManager();
      im.handleScroll(10, 20);
      expect(im.scrollDeltaX).toBe(10);
      expect(im.scrollDeltaY).toBe(20);
    });

    it('accumulates scroll within frame', () => {
      const im = new InputManager();
      im.handleScroll(5, 10);
      im.handleScroll(3, 7);
      expect(im.scrollDeltaX).toBe(8);
      expect(im.scrollDeltaY).toBe(17);
    });

    it('resets scroll delta on resetFrame()', () => {
      const im = new InputManager();
      im.handleScroll(10, 20);
      im.resetFrame();
      expect(im.scrollDeltaX).toBe(0);
      expect(im.scrollDeltaY).toBe(0);
    });
  });

  describe('callback registration', () => {
    it('fires key callback on matching keydown', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onKey('KeyA', fn);
      im.handleKeyDown('KeyA');
      expect(fn).toHaveBeenCalledWith('KeyA');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('does not fire for non-matching key', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onKey('KeyA', fn);
      im.handleKeyDown('KeyB');
      expect(fn).not.toHaveBeenCalled();
    });

    it('fires wildcard key callback for any key', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onKey('*', fn);
      im.handleKeyDown('KeyA');
      im.handleKeyDown('Space');
      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenCalledWith('KeyA');
      expect(fn).toHaveBeenCalledWith('Space');
    });

    it('fires click callback with position on pointerUp', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onClick(fn);
      im.handlePointerDown(0, 100, 200);
      im.handlePointerUp(0, 103, 204);
      expect(fn).toHaveBeenCalledWith(0, 103, 204);
    });

    it('does not invoke onClick after drag exceeding threshold (> 6 px)', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onClick(fn);
      im.handlePointerDown(0, 10, 10);
      im.handlePointerMove(150, 10);
      im.handlePointerUp(0, 150, 10);
      expect(fn).not.toHaveBeenCalled();
    });

    it('does not invoke onClick on orphan pointerUp without matching pointerDown', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onClick(fn);
      im.handlePointerUp(0, 10, 10);
      im.handlePointerDown(0, 10, 10);
      im.handlePointerUp(2, 10, 10);
      expect(fn).not.toHaveBeenCalled();
    });

    it('fires pointerMove callback', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onPointerMove(fn);
      im.handlePointerMove(42, 84);
      expect(fn).toHaveBeenCalledWith(42, 84);
    });

    it('fires scroll callback', () => {
      const im = new InputManager();
      const fn = vi.fn();
      im.onScroll(fn);
      im.handleScroll(10, -20);
      expect(fn).toHaveBeenCalledWith(10, -20);
    });

    it('removes callback via unsubscribe', () => {
      const im = new InputManager();
      const fn = vi.fn();
      const unsub = im.onKey('KeyA', fn);
      im.handleKeyDown('KeyA');
      expect(fn).toHaveBeenCalledTimes(1);

      unsub();
      im.handleKeyDown('KeyA');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('removeAllListeners clears all callbacks', () => {
      const im = new InputManager();
      const keyFn = vi.fn();
      const clickFn = vi.fn();
      const moveFn = vi.fn();
      const scrollFn = vi.fn();

      im.onKey('KeyA', keyFn);
      im.onClick(clickFn);
      im.onPointerMove(moveFn);
      im.onScroll(scrollFn);

      im.removeAllListeners();

      im.handleKeyDown('KeyA');
      im.handlePointerDown(0, 0, 0);
      im.handlePointerUp(0, 0, 0);
      im.handlePointerMove(10, 10);
      im.handleScroll(5, 5);

      expect(keyFn).not.toHaveBeenCalled();
      expect(clickFn).not.toHaveBeenCalled();
      expect(moveFn).not.toHaveBeenCalled();
      expect(scrollFn).not.toHaveBeenCalled();
    });
  });

  describe('DOM attach/detach', () => {
    /**
     * Helper: create a bare EventTarget and dispatch events with custom properties.
     * Node.js has EventTarget but not KeyboardEvent/PointerEvent/WheelEvent,
     * so we use Object.assign on plain Event instances.
     */
    function fireEvent(target: EventTarget, type: string, props: Record<string, unknown>): void {
      const event = Object.assign(new Event(type), props);
      target.dispatchEvent(event);
    }

    it('attaches and responds to keyboard events', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);

      fireEvent(target, 'keydown', { code: 'KeyW' });
      expect(im.isKeyDown('KeyW')).toBe(true);

      fireEvent(target, 'keyup', { code: 'KeyW' });
      expect(im.isKeyDown('KeyW')).toBe(false);
    });

    it('responds to pointer events', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);

      fireEvent(target, 'pointermove', { offsetX: 150, offsetY: 250 });
      expect(im.pointerX).toBe(150);
      expect(im.pointerY).toBe(250);

      fireEvent(target, 'pointerdown', { button: 0, offsetX: 160, offsetY: 260 });
      expect(im.isPointerDown(0)).toBe(true);

      fireEvent(target, 'pointerup', { button: 0, offsetX: 170, offsetY: 270 });
      expect(im.isPointerDown(0)).toBe(false);
    });

    it('responds to wheel events with preventDefault', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);

      // Wheel events should call handleScroll
      fireEvent(target, 'wheel', { deltaX: 5, deltaY: -10, preventDefault: vi.fn() });
      expect(im.scrollDeltaX).toBe(5);
      expect(im.scrollDeltaY).toBe(-10);
    });

    it('ignores repeated keydown events (ke.repeat === true) for onKey', () => {
      const im = new InputManager();
      const target = new EventTarget();
      const fn = vi.fn();
      im.onKey('KeyA', fn);
      im.attach(target);

      fireEvent(target, 'keydown', { code: 'KeyA', repeat: false });
      fireEvent(target, 'keydown', { code: 'KeyA', repeat: true });
      fireEvent(target, 'keydown', { code: 'KeyA', repeat: true });

      expect(fn).toHaveBeenCalledTimes(1);
      expect(im.isKeyDown('KeyA')).toBe(true);
    });

    it('clears held keys, pointer buttons, and click origins on blur, pointercancel, pointerleave, and visibilitychange hidden', () => {
      const fakeWindow = new EventTarget();
      const fakeDocument = Object.assign(new EventTarget(), {
        visibilityState: 'visible',
      });
      vi.stubGlobal('window', fakeWindow);
      vi.stubGlobal('document', fakeDocument);
      try {
        const im = new InputManager();
        const target = new EventTarget();
        const clickFn = vi.fn();
        im.onClick(clickFn);
        im.attach(target);

        // 1. Target blur clears held inputs and prevents orphan click
        fireEvent(target, 'keydown', { code: 'KeyW' });
        fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
        expect(im.isKeyDown('KeyW')).toBe(true);
        expect(im.isPointerDown(0)).toBe(true);
        fireEvent(target, 'blur', {});
        expect(im.isKeyDown('KeyW')).toBe(false);
        expect(im.isPointerDown(0)).toBe(false);
        fireEvent(target, 'pointerup', { button: 0, offsetX: 10, offsetY: 10 });
        expect(clickFn).not.toHaveBeenCalled();

        // 2. Window blur clears held inputs
        fireEvent(target, 'keydown', { code: 'KeyW' });
        fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
        fireEvent(fakeWindow, 'blur', {});
        expect(im.isKeyDown('KeyW')).toBe(false);
        expect(im.isPointerDown(0)).toBe(false);

        // 3. visibilitychange (visible does not clear; hidden clears)
        fireEvent(target, 'keydown', { code: 'KeyW' });
        fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
        fakeDocument.visibilityState = 'visible';
        fireEvent(fakeDocument, 'visibilitychange', {});
        expect(im.isKeyDown('KeyW')).toBe(true);
        expect(im.isPointerDown(0)).toBe(true);

        fakeDocument.visibilityState = 'hidden';
        fireEvent(fakeDocument, 'visibilitychange', {});
        expect(im.isKeyDown('KeyW')).toBe(false);
        expect(im.isPointerDown(0)).toBe(false);

        // 4. pointercancel clears held inputs
        fireEvent(target, 'keydown', { code: 'KeyW' });
        fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
        fireEvent(target, 'pointercancel', {});
        expect(im.isKeyDown('KeyW')).toBe(false);
        expect(im.isPointerDown(0)).toBe(false);

        // 5. pointerleave clears held inputs
        fireEvent(target, 'keydown', { code: 'KeyW' });
        fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
        fireEvent(target, 'pointerleave', {});
        expect(im.isKeyDown('KeyW')).toBe(false);
        expect(im.isPointerDown(0)).toBe(false);

        // detach removes window/document listeners too
        im.detach();
        im.handleKeyDown('KeyW');
        fireEvent(fakeWindow, 'blur', {});
        fireEvent(fakeDocument, 'visibilitychange', {});
        expect(im.isKeyDown('KeyW')).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('scales wheel delta according to deltaMode (LINE=1 -> x16, PAGE=2 -> x800)', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);

      fireEvent(target, 'wheel', { deltaX: 2, deltaY: -3, deltaMode: 1, preventDefault: vi.fn() });
      expect(im.scrollDeltaX).toBe(32);
      expect(im.scrollDeltaY).toBe(-48);

      im.resetFrame();
      fireEvent(target, 'wheel', { deltaX: 1, deltaY: 2, deltaMode: 2, preventDefault: vi.fn() });
      expect(im.scrollDeltaX).toBe(800);
      expect(im.scrollDeltaY).toBe(1600);
    });

    it('respects AttachOptions preventWheelDefault and clickDragThresholdPx', () => {
      const im = new InputManager();
      const target = new EventTarget();
      const clickFn = vi.fn();
      im.onClick(clickFn);
      im.attach(target, { preventWheelDefault: false, clickDragThresholdPx: 20 });

      const preventDefault = vi.fn();
      fireEvent(target, 'wheel', { deltaX: 0, deltaY: 10, deltaMode: 0, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();

      fireEvent(target, 'pointerdown', { button: 0, offsetX: 10, offsetY: 10 });
      fireEvent(target, 'pointerup', { button: 0, offsetX: 25, offsetY: 10 });
      expect(clickFn).toHaveBeenCalledWith(0, 25, 10);
    });

    it('detach removes listeners', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);
      im.detach();

      fireEvent(target, 'keydown', { code: 'KeyA' });
      expect(im.isKeyDown('KeyA')).toBe(false);

      fireEvent(target, 'pointermove', { offsetX: 999, offsetY: 999 });
      expect(im.pointerX).toBe(0);
    });

    it('destroy clears state and detaches', () => {
      const im = new InputManager();
      const target = new EventTarget();
      im.attach(target);

      // Build up some state
      im.handleKeyDown('KeyA');
      im.handlePointerDown(0, 10, 20);
      im.handleScroll(5, 5);
      const fn = vi.fn();
      im.onKey('*', fn);

      im.destroy();

      // State is cleared
      expect(im.isKeyDown('KeyA')).toBe(false);
      expect(im.isPointerDown(0)).toBe(false);
      expect(im.scrollDeltaX).toBe(0);
      expect(im.scrollDeltaY).toBe(0);

      // Listeners are gone: DOM events no longer tracked
      fireEvent(target, 'keydown', { code: 'KeyB' });
      expect(im.isKeyDown('KeyB')).toBe(false);

      // Callbacks are gone
      im.handleKeyDown('Space');
      expect(fn).not.toHaveBeenCalled();
    });
  });

  describe('HTMLElement focus handling', () => {
    function createMockElement(initialAttrs: Record<string, string> = {}, initialOutline?: string) {
      const style: Record<string, string> = {};
      if (initialOutline !== undefined) {
        style.outline = initialOutline;
      }
      return Object.assign(new EventTarget(), {
        _attrs: { ...initialAttrs } as Record<string, string>,
        hasAttribute(name: string) { return name in this._attrs; },
        setAttribute(name: string, value: string) { this._attrs[name] = value; },
        removeAttribute(name: string) { delete this._attrs[name]; },
        getAttribute(name: string) { return this._attrs[name] ?? null; },
        style,
        focus: vi.fn(),
      });
    }

    it('sets tabindex="0" without forcing outline="none" or stealing focus when autoFocus is false', () => {
      const im = new InputManager();
      const el = createMockElement({}, '2px solid blue');
      const origHTML = globalThis.HTMLElement;
      globalThis.HTMLElement = EventTarget as unknown as typeof HTMLElement;
      try {
        im.attach(el, { autoFocus: false });
        expect(el.getAttribute('tabindex')).toBe('0');
        expect(el.style.outline).toBe('2px solid blue');
        expect(el.focus).not.toHaveBeenCalled();

        im.detach();
        expect(el.hasAttribute('tabindex')).toBe(false);
        expect(el.getAttribute('tabindex')).toBeNull();
        expect(el.style.outline).toBe('2px solid blue');
      } finally {
        globalThis.HTMLElement = origHTML;
      }
    });

    it('focuses target only when autoFocus: true is passed', () => {
      const im = new InputManager();
      const el = createMockElement();
      const origHTML = globalThis.HTMLElement;
      globalThis.HTMLElement = EventTarget as unknown as typeof HTMLElement;
      try {
        im.attach(el, { autoFocus: true });
        expect(el.getAttribute('tabindex')).toBe('0');
        expect(el.style.outline).toBeUndefined();
        expect(el.focus).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.HTMLElement = origHTML;
      }
    });

    it('does not overwrite or remove existing tabindex on attach/detach', () => {
      const im = new InputManager();
      const el = createMockElement({ tabindex: '-1' });
      const origHTML = globalThis.HTMLElement;
      globalThis.HTMLElement = EventTarget as unknown as typeof HTMLElement;
      try {
        im.attach(el);
        expect(el.getAttribute('tabindex')).toBe('-1');
        im.detach();
        expect(el.getAttribute('tabindex')).toBe('-1');
      } finally {
        globalThis.HTMLElement = origHTML;
      }
    });

    it('re-focuses target on pointerdown', () => {
      const im = new InputManager();
      const el = createMockElement();
      const origHTML = globalThis.HTMLElement;
      globalThis.HTMLElement = EventTarget as unknown as typeof HTMLElement;
      try {
        im.attach(el);
        el.focus.mockClear();

        const event = Object.assign(new Event('pointerdown'), { button: 0, offsetX: 10, offsetY: 10 });
        el.dispatchEvent(event);
        expect(el.focus).toHaveBeenCalled();
      } finally {
        globalThis.HTMLElement = origHTML;
      }
    });
  });
});
