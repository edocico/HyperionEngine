// plugin-context.ts — Full PluginContext v3 with Mode A/B/C rendering parity and auto-cleanup (C4.5)

import type { GameLoop, HookFn, HookPhase } from './game-loop';
import type { EventBus, HyperionEventMap } from './event-bus';
import type { Hyperion } from './hyperion';
import type {
  ActivePointer,
  ClickCallback,
  DragCallback,
  GestureCallback,
  InputManager,
  KeyCallback,
  ModifierState,
  PointerButtonCallback,
  PointerMoveCallback,
  ScrollCallback,
  Unsubscribe,
} from './input-manager';
import type { Renderer } from './renderer';
import type { RenderPass } from './render/render-pass';
import type { MaterialDescriptor } from './render/material-registry';
import { BoundsVisualizerPass } from './debug/bounds-visualizer';
import { DebugLinePass } from './render/passes/debug-line-pass';

export interface PluginSystemsAPI {
  addPreTick(fn: HookFn, priority?: number): void;
  removePreTick(fn: HookFn): void;
  addPostTick(fn: HookFn, priority?: number): void;
  removePostTick(fn: HookFn): void;
  addFrameEnd(fn: HookFn, priority?: number): void;
  removeFrameEnd(fn: HookFn): void;
}

export interface PluginEventAPI<TMap extends Record<string, unknown> = HyperionEventMap> {
  on<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void;
  off<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void;
  once<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void;
  emit<K extends keyof TMap & string>(event: K, data: TMap[K]): void;
}

export interface PluginInputAPI {
  isKeyDown(code: string): boolean;
  isKeyJustPressed(code: string): boolean;
  isKeyJustReleased(code: string): boolean;
  isMouseButtonDown(button: number): boolean;
  isMouseButtonJustPressed(button: number): boolean;
  isMouseButtonJustReleased(button: number): boolean;
  readonly modifiers: ModifierState;
  readonly pointerX: number;
  readonly pointerY: number;
  readonly pointerDeltaX: number;
  readonly pointerDeltaY: number;
  readonly scrollDeltaX: number;
  readonly scrollDeltaY: number;
  readonly activePointers: ReadonlyMap<number, ActivePointer>;
  onKey(code: string, fn: KeyCallback): Unsubscribe;
  onKeyUp(code: string, fn: KeyCallback): Unsubscribe;
  onClick(fn: ClickCallback): Unsubscribe;
  onDoubleClick(fn: ClickCallback): Unsubscribe;
  onPointerDown(fn: PointerButtonCallback): Unsubscribe;
  onPointerUp(fn: PointerButtonCallback): Unsubscribe;
  onPointerMove(fn: PointerMoveCallback): Unsubscribe;
  onScroll(fn: ScrollCallback): Unsubscribe;
  onDragStart(fn: DragCallback): Unsubscribe;
  onDragMove(fn: DragCallback): Unsubscribe;
  onDragEnd(fn: DragCallback): Unsubscribe;
  onGesture(fn: GestureCallback): Unsubscribe;
}

export interface WorkerRenderingBridge {
  registerWorkerPass?(name: string, moduleUrl: string, params?: Record<string, unknown>): void;
  updateWorkerPass?(name: string, params: Record<string, unknown>): void;
  unregisterWorkerPass?(name: string): void;
  registerMaterial?(id: number, desc: MaterialDescriptor): void;
  updateMaterialUniforms?(id: number, uniforms: Float32Array | readonly number[]): void;
  unregisterMaterial?(id: number): void;
  registerPrimitiveType?(typeId: number, wgslSource: string): void;
  addPostProcessPass?(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void;
  updatePostProcessUniforms?(name: string, uniforms: Float32Array | readonly number[]): void;
  removePostProcessPass?(name: string): void;
}

export interface PluginRenderingAPI {
  /** Register an in-process RenderPass (Modes B & C only; throws in Mode A). */
  addPass(pass: RenderPass): void;
  /** Remove an in-process RenderPass (Modes B & C only; throws in Mode A). */
  removePass(name: string): void;
  /** Register a portable worker/ESM RenderPass module across Modes A, B, and C. */
  registerWorkerPass(name: string, moduleUrl: string, params?: Record<string, unknown>): void;
  /** Update parameters of a registered worker/ESM pass across Modes A, B, and C. */
  updateWorkerPass(name: string, params: Record<string, unknown>): void;
  /** Remove and destroy a registered worker/ESM pass across Modes A, B, and C. */
  unregisterWorkerPass(name: string): void;
  /** Declarative/custom Bind Group 3 material registration (Modes A, B, and C). */
  registerMaterial(id: number, descriptor: MaterialDescriptor): void;
  updateMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]): void;
  unregisterMaterial(id: number): void;
  /** Plugin primitive type shader registration (`64..127`, Modes A, B, and C). */
  registerPrimitiveType(typeId: number, wgslSource: string): void;
  /** Full-screen post-process pass registration over `scene-hdr` (Modes A, B, and C). */
  addPostProcessPass(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void;
  updatePostProcessUniforms(name: string, uniforms: Float32Array | readonly number[]): void;
  removePostProcessPass(name: string): void;
}

export interface PluginGpuAPI {
  readonly device: GPUDevice;
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer;
  createTexture(descriptor: GPUTextureDescriptor): GPUTexture;
  destroyTracked(): void;
}

function createPluginGpuAPI(device: GPUDevice): PluginGpuAPI {
  const trackedBuffers: GPUBuffer[] = [];
  const trackedTextures: GPUTexture[] = [];
  return {
    device,
    createBuffer(descriptor) {
      const buf = device.createBuffer(descriptor);
      trackedBuffers.push(buf);
      return buf;
    },
    createTexture(descriptor) {
      const tex = device.createTexture(descriptor);
      trackedTextures.push(tex);
      return tex;
    },
    destroyTracked() {
      for (const buf of trackedBuffers) buf.destroy();
      for (const tex of trackedTextures) tex.destroy();
      trackedBuffers.length = 0;
      trackedTextures.length = 0;
    },
  };
}

export interface PluginStorageAPI {
  createMap<T>(name: string): Map<number, T>;
  getMap<T>(name: string): Map<number, T> | undefined;
  destroyAll(): void;
}

function createPluginStorageAPI(sharedMaps?: Map<string, Map<number, unknown>>): PluginStorageAPI {
  const backing = sharedMaps ?? new Map<string, Map<number, unknown>>();
  const ownedNames = new Set<string>();
  return {
    createMap<T>(name: string): Map<number, T> {
      const existing = backing.get(name);
      if (existing) {
        ownedNames.add(name);
        return existing as Map<number, T>;
      }
      const map = new Map<number, T>();
      backing.set(name, map as Map<number, unknown>);
      ownedNames.add(name);
      return map;
    },
    getMap<T>(name: string): Map<number, T> | undefined {
      return backing.get(name) as Map<number, T> | undefined;
    },
    destroyAll() {
      for (const name of ownedNames) {
        backing.delete(name);
      }
      ownedNames.clear();
    },
  };
}

export interface PluginContextDeps {
  engine: Hyperion;
  loop: GameLoop;
  eventBus: EventBus<HyperionEventMap>;
  renderer: Renderer | null;
  input?: InputManager;
  storageMaps?: Map<string, Map<number, unknown>>;
  workerRendering?: WorkerRenderingBridge;
}

interface LocalWorkerPassRecord {
  readonly name: string;
  readonly moduleUrl: string;
  params: Record<string, unknown>;
  pass: RenderPass | null;
  hook?: HookFn;
  update?: (params: Record<string, unknown>) => void;
  destroy?: () => void;
  disposed: boolean;
}

export class PluginContext {
  readonly engine: Hyperion;
  readonly systems: PluginSystemsAPI;
  readonly events: PluginEventAPI<HyperionEventMap>;
  readonly input: PluginInputAPI | null;
  readonly rendering: PluginRenderingAPI | null;
  readonly gpu: PluginGpuAPI | null;
  readonly storage: PluginStorageAPI;

  private readonly trackedHooks: Array<{ phase: HookPhase; fn: HookFn }> = [];
  private readonly trackedEvents: Array<{ event: string; fn: (data: unknown) => void }> = [];
  private readonly trackedInputs = new Set<Unsubscribe>();
  private readonly trackedPasses = new Set<string>();
  private readonly trackedWorkerPasses = new Set<string>();
  private readonly trackedMaterials = new Set<number>();
  private readonly trackedPostFX = new Set<string>();
  private readonly localWorkerPasses = new Map<string, LocalWorkerPassRecord>();
  private readonly loop: GameLoop;
  private readonly eventBus: EventBus<HyperionEventMap>;
  private readonly renderer: Renderer | null;
  private disposed = false;

  constructor(deps: PluginContextDeps) {
    this.engine = deps.engine;
    this.loop = deps.loop;
    this.eventBus = deps.eventBus;
    this.renderer = deps.renderer;

    this.systems = {
      addPreTick: (fn, priority) => {
        this.trackedHooks.push({ phase: 'preTick', fn });
        deps.loop.addHook('preTick', fn, priority);
      },
      removePreTick: (fn) => {
        this.untrackHook('preTick', fn);
        deps.loop.removeHook('preTick', fn);
      },
      addPostTick: (fn, priority) => {
        this.trackedHooks.push({ phase: 'postTick', fn });
        deps.loop.addHook('postTick', fn, priority);
      },
      removePostTick: (fn) => {
        this.untrackHook('postTick', fn);
        deps.loop.removeHook('postTick', fn);
      },
      addFrameEnd: (fn, priority) => {
        this.trackedHooks.push({ phase: 'frameEnd', fn });
        deps.loop.addHook('frameEnd', fn, priority);
      },
      removeFrameEnd: (fn) => {
        this.untrackHook('frameEnd', fn);
        deps.loop.removeHook('frameEnd', fn);
      },
    };

    this.events = {
      on: (event, fn) => {
        const cb = fn as (data: unknown) => void;
        this.trackedEvents.push({ event, fn: cb });
        deps.eventBus.on(event, fn);
      },
      off: (event, fn) => {
        const cb = fn as (data: unknown) => void;
        for (let i = this.trackedEvents.length - 1; i >= 0; i--) {
          if (this.trackedEvents[i].event === event && this.trackedEvents[i].fn === cb) {
            this.trackedEvents.splice(i, 1);
            break;
          }
        }
        deps.eventBus.off(event, fn);
      },
      once: (event, fn) => {
        const wrapper = (data: HyperionEventMap[typeof event]) => {
          for (let i = this.trackedEvents.length - 1; i >= 0; i--) {
            if (this.trackedEvents[i].event === event && this.trackedEvents[i].fn === (wrapper as (d: unknown) => void)) {
              this.trackedEvents.splice(i, 1);
              break;
            }
          }
          deps.eventBus.off(event, wrapper);
          fn(data);
        };
        this.trackedEvents.push({ event, fn: wrapper as (data: unknown) => void });
        deps.eventBus.on(event, wrapper);
      },
      emit: (event, data) => deps.eventBus.emit(event, data),
    };

    this.input = deps.input ? this.createInputAPI(deps.input) : null;

    const renderer = deps.renderer;
    const wb = deps.workerRendering;
    if (renderer || wb) {
      this.rendering = this.createRenderingAPI(renderer, wb ?? null);
    } else {
      this.rendering = null;
    }

    this.gpu = renderer ? createPluginGpuAPI(renderer.device) : null;
    this.storage = createPluginStorageAPI(deps.storageMaps);
  }

  private untrackHook(phase: HookPhase, fn: HookFn): void {
    for (let i = this.trackedHooks.length - 1; i >= 0; i--) {
      if (this.trackedHooks[i].phase === phase && this.trackedHooks[i].fn === fn) {
        this.trackedHooks.splice(i, 1);
        break;
      }
    }
  }

  private createInputAPI(inputManager: InputManager): PluginInputAPI {
    const track = (unsub: Unsubscribe): Unsubscribe => {
      this.trackedInputs.add(unsub);
      return () => {
        this.trackedInputs.delete(unsub);
        unsub();
      };
    };
    return {
      isKeyDown: (code) => inputManager.isKeyDown(code),
      isKeyJustPressed: (code) => inputManager.isKeyJustPressed(code),
      isKeyJustReleased: (code) => inputManager.isKeyJustReleased(code),
      isMouseButtonDown: (button) => inputManager.isPointerDown(button),
      isMouseButtonJustPressed: (button) => inputManager.isPointerJustPressed(button),
      isMouseButtonJustReleased: (button) => inputManager.isPointerJustReleased(button),
      get modifiers() { return inputManager.modifiers; },
      get pointerX() { return inputManager.pointerX; },
      get pointerY() { return inputManager.pointerY; },
      get pointerDeltaX() { return inputManager.pointerDeltaX; },
      get pointerDeltaY() { return inputManager.pointerDeltaY; },
      get scrollDeltaX() { return inputManager.scrollDeltaX; },
      get scrollDeltaY() { return inputManager.scrollDeltaY; },
      get activePointers() { return inputManager.activePointers; },
      onKey: (code, fn) => track(inputManager.onKey(code, fn)),
      onKeyUp: (code, fn) => track(inputManager.onKeyUp(code, fn)),
      onClick: (fn) => track(inputManager.onClick(fn)),
      onDoubleClick: (fn) => track(inputManager.onDoubleClick(fn)),
      onPointerDown: (fn) => track(inputManager.onPointerDown(fn)),
      onPointerUp: (fn) => track(inputManager.onPointerUp(fn)),
      onPointerMove: (fn) => track(inputManager.onPointerMove(fn)),
      onScroll: (fn) => track(inputManager.onScroll(fn)),
      onDragStart: (fn) => track(inputManager.onDragStart(fn)),
      onDragMove: (fn) => track(inputManager.onDragMove(fn)),
      onDragEnd: (fn) => track(inputManager.onDragEnd(fn)),
      onGesture: (fn) => track(inputManager.onGesture(fn)),
    };
  }

  private createRenderingAPI(
    renderer: Renderer | null,
    wb: WorkerRenderingBridge | null,
  ): PluginRenderingAPI {
    const modeAMessage = (method: string) =>
      `PluginRenderingAPI.${method}() is unavailable in Mode A (OffscreenCanvas in RenderWorker): use registerWorkerPass() or declarative Material/Post-FX APIs instead.`;

    const teardownLocalWorkerPass = (rec: LocalWorkerPassRecord) => {
      rec.disposed = true;
      if (rec.hook) {
        this.loop.removeHook('postTick', rec.hook);
        rec.hook = undefined;
      }
      if (rec.pass && renderer) {
        try { renderer.removePass(rec.pass.name); } catch {}
        try { rec.destroy?.(); } catch {}
        try { rec.pass.destroy(); } catch {}
        rec.pass = null;
      }
    };

    const mountLocalWorkerPass = (rec: LocalWorkerPassRecord) => {
      if (!renderer || rec.disposed) return;
      if (rec.moduleUrl === 'hyperion:bounds-visualizer') {
        const maxItems = typeof rec.params.maxItems === 'number' ? rec.params.maxItems : 1000;
        let enabled = rec.params.enabled !== false;
        const pass = new BoundsVisualizerPass(maxItems);
        pass.setEnabled(enabled);
        const hook: HookFn = (_dt, views) => {
          if (!enabled || !views) return;
          pass.generateFromBounds(views.bounds, views.entityCount, views.renderMeta);
        };
        rec.pass = pass;
        rec.hook = hook;
        rec.update = (next) => {
          if (typeof next.enabled === 'boolean') {
            enabled = next.enabled;
            pass.setEnabled(enabled);
          }
        };
        this.loop.addHook('postTick', hook);
        renderer.addPass(pass);
        return;
      }
      if (rec.moduleUrl === 'hyperion:physics-debug') {
        const maxItems = typeof rec.params.maxItems === 'number' ? rec.params.maxItems : 8192;
        const pass = new DebugLinePass(maxItems);
        pass.setEnabled(Boolean(rec.params.enabled));
        rec.pass = pass;
        rec.update = (next) => {
          if (typeof next.enabled === 'boolean') pass.setEnabled(next.enabled);
        };
        renderer.addPass(pass);
        return;
      }
      void import(/* @vite-ignore */ rec.moduleUrl).then((mod: {
        createPass?: (params?: Record<string, unknown>) => RenderPass | {
          pass: RenderPass;
          update?: (params: Record<string, unknown>) => void;
          destroy?: () => void;
        };
      }) => {
        if (rec.disposed || this.localWorkerPasses.get(rec.name) !== rec) return;
        if (typeof mod.createPass !== 'function') {
          throw new Error(`WorkerRenderPass module '${rec.moduleUrl}' must export createPass(params)`);
        }
        const created = mod.createPass(rec.params);
        if ('pass' in created) {
          rec.pass = created.pass;
          rec.update = created.update;
          rec.destroy = created.destroy;
        } else {
          rec.pass = created;
        }
        if (rec.pass) renderer.addPass(rec.pass);
      }).catch((err) => {
        console.error(`[Hyperion] Local worker pass '${rec.name}' failed to load:`, err);
      });
    };

    return {
      addPass: (pass) => {
        if (!renderer) throw new Error(modeAMessage('addPass'));
        this.trackedPasses.add(pass.name);
        renderer.addPass(pass);
      },
      removePass: (name) => {
        if (!renderer) throw new Error(modeAMessage('removePass'));
        this.trackedPasses.delete(name);
        renderer.removePass(name);
      },
      registerWorkerPass: (name, moduleUrl, params) => {
        this.trackedWorkerPasses.add(name);
        if (wb?.registerWorkerPass) {
          wb.registerWorkerPass(name, moduleUrl, params);
        } else if (renderer) {
          const prev = this.localWorkerPasses.get(name);
          if (prev) teardownLocalWorkerPass(prev);
          const rec: LocalWorkerPassRecord = {
            name,
            moduleUrl,
            params: { ...(params ?? {}) },
            pass: null,
            disposed: false,
          };
          this.localWorkerPasses.set(name, rec);
          mountLocalWorkerPass(rec);
        }
      },
      updateWorkerPass: (name, params) => {
        if (wb?.updateWorkerPass) {
          wb.updateWorkerPass(name, params);
        } else if (renderer) {
          const rec = this.localWorkerPasses.get(name);
          if (!rec) return;
          const prevMax = rec.params.maxItems;
          rec.params = { ...rec.params, ...params };
          if (params.maxItems !== undefined && params.maxItems !== prevMax) {
            teardownLocalWorkerPass(rec);
            rec.disposed = false;
            mountLocalWorkerPass(rec);
          } else {
            rec.update?.(params);
          }
        }
      },
      unregisterWorkerPass: (name) => {
        this.trackedWorkerPasses.delete(name);
        if (wb?.unregisterWorkerPass) {
          wb.unregisterWorkerPass(name);
        } else if (renderer) {
          const rec = this.localWorkerPasses.get(name);
          if (rec) {
            this.localWorkerPasses.delete(name);
            teardownLocalWorkerPass(rec);
          }
        }
      },
      registerMaterial: (id, descriptor) => {
        this.trackedMaterials.add(id);
        if (renderer) renderer.registerMaterial?.(id, descriptor);
        else wb?.registerMaterial?.(id, descriptor);
      },
      updateMaterialUniforms: (id, uniforms) => {
        if (renderer) renderer.updateMaterialUniforms?.(id, uniforms);
        else wb?.updateMaterialUniforms?.(id, uniforms);
      },
      unregisterMaterial: (id) => {
        this.trackedMaterials.delete(id);
        if (renderer) renderer.unregisterMaterial?.(id);
        else wb?.unregisterMaterial?.(id);
      },
      registerPrimitiveType: (typeId, wgslSource) => {
        if (renderer) renderer.registerPrimitiveType?.(typeId, wgslSource);
        else wb?.registerPrimitiveType?.(typeId, wgslSource);
      },
      addPostProcessPass: (name, wgslSource, uniforms) => {
        this.trackedPostFX.add(name);
        if (renderer) renderer.addPostProcessPass?.(name, wgslSource, uniforms);
        else wb?.addPostProcessPass?.(name, wgslSource, uniforms);
      },
      updatePostProcessUniforms: (name, uniforms) => {
        if (renderer) renderer.updatePostProcessUniforms?.(name, uniforms);
        else wb?.updatePostProcessUniforms?.(name, uniforms);
      },
      removePostProcessPass: (name) => {
        this.trackedPostFX.delete(name);
        if (renderer) renderer.removePostProcessPass?.(name);
        else wb?.removePostProcessPass?.(name);
      },
    };
  }

  /**
   * Automatically release every resource acquired through this context when its
   * owning plugin is uninstalled or the engine shuts down (C4.5).
   * @internal
   */
  _dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const h of this.trackedHooks.splice(0)) {
      this.loop.removeHook(h.phase, h.fn);
    }
    for (const ev of this.trackedEvents.splice(0)) {
      this.eventBus.off(ev.event, ev.fn);
    }
    for (const unsub of Array.from(this.trackedInputs)) {
      try { unsub(); } catch {}
    }
    this.trackedInputs.clear();

    for (const passName of Array.from(this.trackedWorkerPasses)) {
      try { this.rendering?.unregisterWorkerPass(passName); } catch {}
    }
    this.trackedWorkerPasses.clear();

    for (const passName of Array.from(this.trackedPasses)) {
      try { this.renderer?.removePass(passName); } catch {}
    }
    this.trackedPasses.clear();

    for (const matId of Array.from(this.trackedMaterials)) {
      try { this.rendering?.unregisterMaterial(matId); } catch {}
    }
    this.trackedMaterials.clear();

    for (const fxName of Array.from(this.trackedPostFX)) {
      try { this.rendering?.removePostProcessPass(fxName); } catch {}
    }
    this.trackedPostFX.clear();

    try { this.gpu?.destroyTracked(); } catch {}
    try { this.storage.destroyAll(); } catch {}
  }
}
