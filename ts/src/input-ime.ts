/**
 * IME and text input controller supporting `EditContext` (when available and
 * opted in) with a universal hidden offscreen `<textarea>` fallback.
 *
 * Also exposes programmatic simulation helpers (`simulateTextInput`,
 * `simulateCompositionStart/Update/End`, `simulateBeforeInput`) for headless
 * tests and custom virtual keyboards.
 */

export type TextInputUnsubscribe = () => void;

export interface TextInputEvent {
  readonly text: string;
  readonly isComposing: boolean;
}

export interface CompositionUpdateEvent {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export interface BeforeInputEvent {
  readonly inputType: string;
  readonly data: string | null;
  readonly isComposing: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

export interface TextInputOptions {
  /** Use the `EditContext` API when available on `globalThis`. Defaults to false (uses hidden textarea). */
  preferEditContext?: boolean;
  /** Initial bounds of the active text input caret/field in CSS pixels. */
  bounds?: { x: number; y: number; width: number; height: number };
  /** Initial text value synced into the IME buffer. */
  initialText?: string;
}

interface EditContextLike {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  updateControlBounds?(rect: DOMRectReadOnly): void;
  updateSelectionBounds?(rect: DOMRectReadOnly): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
  removeEventListener(type: string, listener: (e: Event) => void): void;
}

type TextInputListener = (e: TextInputEvent) => void;
type CompositionListener = (e: CompositionUpdateEvent) => void;
type BeforeInputListener = (e: BeforeInputEvent) => void;

export class TextInputController {
  private _active = false;
  private _composing = false;
  private _compositionText = '';
  private _selectionStart = 0;
  private _selectionEnd = 0;
  private _bounds = { x: 0, y: 0, width: 1, height: 1 };
  private _mode: 'none' | 'edit-context' | 'textarea' = 'none';

  private textarea: HTMLTextAreaElement | null = null;
  private editContext: EditContextLike | null = null;
  private targetEl: HTMLElement | null = null;

  private readonly textListeners = new Set<TextInputListener>();
  private readonly compStartListeners = new Set<CompositionListener>();
  private readonly compUpdateListeners = new Set<CompositionListener>();
  private readonly compEndListeners = new Set<CompositionListener>();
  private readonly beforeInputListeners = new Set<BeforeInputListener>();

  private readonly onTextareaInput = (): void => {
    const el = this.textarea;
    if (!el || this._composing) return;
    if (el.value.length > 0) {
      const text = el.value;
      el.value = '';
      this._selectionStart = 0;
      this._selectionEnd = 0;
      this.emitTextInput(text, false);
    }
  };

  private readonly onTextareaBeforeInput = (e: Event): void => {
    const ie = e as InputEvent;
    const ev = this.emitBeforeInput(
      ie.inputType ?? 'insertText',
      ie.data ?? null,
      Boolean(ie.isComposing || this._composing),
    );
    if (ev.defaultPrevented && typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
  };

  private readonly onTextareaCompStart = (e: Event): void => {
    const ce = e as CompositionEvent;
    this.simulateCompositionStart(ce.data ?? '');
  };

  private readonly onTextareaCompUpdate = (e: Event): void => {
    const ce = e as CompositionEvent;
    const text = ce.data ?? '';
    this.simulateCompositionUpdate(text, text.length, text.length);
  };

  private readonly onTextareaCompEnd = (e: Event): void => {
    const ce = e as CompositionEvent;
    const text = ce.data ?? this._compositionText;
    if (this.textarea) {
      this.textarea.value = '';
    }
    this.simulateCompositionEnd(text);
  };

  private readonly onEditContextTextUpdate = (e: Event): void => {
    const ev = e as unknown as {
      text?: string;
      selectionStart?: number;
      selectionEnd?: number;
    };
    const text = ev.text ?? '';
    this._selectionStart = ev.selectionStart ?? 0;
    this._selectionEnd = ev.selectionEnd ?? text.length;
    if (this._composing) {
      this._compositionText = text;
      this.emitComp(this.compUpdateListeners, text);
    } else if (text.length > 0) {
      this.emitTextInput(text, false);
    }
  };

  private readonly onEditContextCompStart = (e: Event): void => {
    const ev = e as unknown as { text?: string };
    this.simulateCompositionStart(ev.text ?? '');
  };

  private readonly onEditContextCompEnd = (e: Event): void => {
    const ev = e as unknown as { text?: string };
    this.simulateCompositionEnd(ev.text ?? this._compositionText);
  };

  get active(): boolean {
    return this._active;
  }

  get composing(): boolean {
    return this._composing;
  }

  get compositionText(): string {
    return this._compositionText;
  }

  get selectionStart(): number {
    return this._selectionStart;
  }

  get selectionEnd(): number {
    return this._selectionEnd;
  }

  get mode(): 'none' | 'edit-context' | 'textarea' {
    return this._mode;
  }

  /** Attach an optional host element for EditContext binding. */
  attachTarget(target: EventTarget | null): void {
    this.targetEl =
      typeof HTMLElement !== 'undefined' && target instanceof HTMLElement
        ? target
        : null;
  }

  /** Activate IME text input using `EditContext` (if opted in & available) or a hidden `<textarea>`. */
  activate(opts: TextInputOptions = {}): void {
    if (this._active) {
      if (opts.bounds) {
        this.setBounds(opts.bounds.x, opts.bounds.y, opts.bounds.width, opts.bounds.height);
      }
      return;
    }
    this._active = true;
    if (opts.bounds) {
      this._bounds = { ...opts.bounds };
    }
    if (opts.initialText !== undefined) {
      this._selectionStart = opts.initialText.length;
      this._selectionEnd = opts.initialText.length;
    }

    const EditContextCtor = (globalThis as { EditContext?: new (init?: Record<string, unknown>) => EditContextLike }).EditContext;
    if (opts.preferEditContext && EditContextCtor) {
      try {
        const ec = new EditContextCtor({
          text: opts.initialText ?? '',
          selectionStart: this._selectionStart,
          selectionEnd: this._selectionEnd,
        });
        ec.addEventListener('textupdate', this.onEditContextTextUpdate);
        ec.addEventListener('compositionstart', this.onEditContextCompStart);
        ec.addEventListener('compositionend', this.onEditContextCompEnd);
        this.editContext = ec;
        this._mode = 'edit-context';
        if (this.targetEl && 'editContext' in this.targetEl) {
          (this.targetEl as HTMLElement & { editContext: EditContextLike | null }).editContext = ec;
        }
        this.applyBounds();
        return;
      } catch {
        // Fall through cleanly to hidden textarea bridge.
      }
    }

    if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
      const ta = document.createElement('textarea');
      ta.setAttribute('aria-hidden', 'true');
      ta.setAttribute('tabindex', '-1');
      ta.autocomplete = 'off';
      ta.autocapitalize = 'off';
      ta.spellcheck = false;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      ta.style.border = '0';
      ta.style.padding = '0';
      ta.style.margin = '0';
      ta.style.resize = 'none';
      ta.style.overflow = 'hidden';
      ta.addEventListener('input', this.onTextareaInput);
      ta.addEventListener('beforeinput', this.onTextareaBeforeInput);
      ta.addEventListener('compositionstart', this.onTextareaCompStart);
      ta.addEventListener('compositionupdate', this.onTextareaCompUpdate);
      ta.addEventListener('compositionend', this.onTextareaCompEnd);
      document.body.appendChild(ta);
      this.textarea = ta;
      this._mode = 'textarea';
      this.applyBounds();
      if (typeof ta.focus === 'function') {
        ta.focus({ preventScroll: true });
      }
    } else {
      this._mode = 'none';
    }
  }

  /** Deactivate IME text input and tear down any active DOM bridge. */
  deactivate(): void {
    this._active = false;
    this._composing = false;
    this._compositionText = '';
    this._selectionStart = 0;
    this._selectionEnd = 0;
    this.teardownBridge();
  }

  /** Update the caret/field screen bounds (CSS px) so the OS IME candidate window aligns cleanly. */
  setBounds(x: number, y: number, width: number, height: number): void {
    this._bounds = { x, y, width: Math.max(1, width), height: Math.max(1, height) };
    this.applyBounds();
  }

  onTextInput(cb: TextInputListener): TextInputUnsubscribe {
    this.textListeners.add(cb);
    return () => {
      this.textListeners.delete(cb);
    };
  }

  onCompositionStart(cb: CompositionListener): TextInputUnsubscribe {
    this.compStartListeners.add(cb);
    return () => {
      this.compStartListeners.delete(cb);
    };
  }

  onCompositionUpdate(cb: CompositionListener): TextInputUnsubscribe {
    this.compUpdateListeners.add(cb);
    return () => {
      this.compUpdateListeners.delete(cb);
    };
  }

  onCompositionEnd(cb: CompositionListener): TextInputUnsubscribe {
    this.compEndListeners.add(cb);
    return () => {
      this.compEndListeners.delete(cb);
    };
  }

  onBeforeInput(cb: BeforeInputListener): TextInputUnsubscribe {
    this.beforeInputListeners.add(cb);
    return () => {
      this.beforeInputListeners.delete(cb);
    };
  }

  // ── Programmatic / headless simulation helpers ───────────────────

  simulateTextInput(text: string, isComposing = false): void {
    this.emitTextInput(text, isComposing);
  }

  simulateCompositionStart(text = ''): void {
    this._composing = true;
    this._compositionText = text;
    this._selectionStart = text.length;
    this._selectionEnd = text.length;
    this.emitComp(this.compStartListeners, text);
  }

  simulateCompositionUpdate(text: string, selectionStart = text.length, selectionEnd = selectionStart): void {
    this._composing = true;
    this._compositionText = text;
    this._selectionStart = selectionStart;
    this._selectionEnd = selectionEnd;
    this.emitComp(this.compUpdateListeners, text);
  }

  simulateCompositionEnd(text = this._compositionText): void {
    this._composing = false;
    this._compositionText = '';
    this._selectionStart = text.length;
    this._selectionEnd = text.length;
    this.emitComp(this.compEndListeners, text);
    if (text.length > 0) {
      this.emitTextInput(text, false);
    }
  }

  simulateBeforeInput(inputType: string, data: string | null = null, isComposing = this._composing): BeforeInputEvent {
    return this.emitBeforeInput(inputType, data, isComposing);
  }

  removeAllListeners(): void {
    this.textListeners.clear();
    this.compStartListeners.clear();
    this.compUpdateListeners.clear();
    this.compEndListeners.clear();
    this.beforeInputListeners.clear();
  }

  destroy(): void {
    this.deactivate();
    this.targetEl = null;
    this.removeAllListeners();
  }

  private applyBounds(): void {
    const { x, y, width, height } = this._bounds;
    if (this.textarea) {
      this.textarea.style.left = `${x}px`;
      this.textarea.style.top = `${y}px`;
      this.textarea.style.width = `${width}px`;
      this.textarea.style.height = `${height}px`;
    }
    if (this.editContext && typeof DOMRectReadOnly !== 'undefined') {
      const rect = new DOMRectReadOnly(x, y, width, height);
      this.editContext.updateControlBounds?.(rect);
      this.editContext.updateSelectionBounds?.(rect);
    }
  }

  private teardownBridge(): void {
    if (this.textarea) {
      this.textarea.removeEventListener('input', this.onTextareaInput);
      this.textarea.removeEventListener('beforeinput', this.onTextareaBeforeInput);
      this.textarea.removeEventListener('compositionstart', this.onTextareaCompStart);
      this.textarea.removeEventListener('compositionupdate', this.onTextareaCompUpdate);
      this.textarea.removeEventListener('compositionend', this.onTextareaCompEnd);
      this.textarea.remove();
      this.textarea = null;
    }
    if (this.editContext) {
      this.editContext.removeEventListener('textupdate', this.onEditContextTextUpdate);
      this.editContext.removeEventListener('compositionstart', this.onEditContextCompStart);
      this.editContext.removeEventListener('compositionend', this.onEditContextCompEnd);
      if (this.targetEl && 'editContext' in this.targetEl) {
        (this.targetEl as HTMLElement & { editContext: EditContextLike | null }).editContext = null;
      }
      this.editContext = null;
    }
    this._mode = 'none';
  }

  private emitTextInput(text: string, isComposing: boolean): void {
    const ev: TextInputEvent = { text, isComposing };
    for (const fn of this.textListeners) {
      fn(ev);
    }
  }

  private emitComp(set: Set<CompositionListener>, text: string): void {
    const ev: CompositionUpdateEvent = {
      text,
      selectionStart: this._selectionStart,
      selectionEnd: this._selectionEnd,
    };
    for (const fn of set) {
      fn(ev);
    }
  }

  private emitBeforeInput(inputType: string, data: string | null, isComposing: boolean): BeforeInputEvent {
    let prevented = false;
    const ev: BeforeInputEvent = {
      inputType,
      data,
      isComposing,
      get defaultPrevented() {
        return prevented;
      },
      preventDefault() {
        prevented = true;
      },
    };
    for (const fn of this.beforeInputListeners) {
      fn(ev);
    }
    return ev;
  }
}
