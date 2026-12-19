// ts/src/resilience.ts — Runtime resilience types, shadow reconstruction,
// canvas replacement for Mode A -> B fallback, and GPU state journal (C9.2/C9.3).

import type { BackpressuredProducer } from './backpressure';
import type { LightingQuality } from './lighting-api';
import type { ParticleEmitterConfig, ParticleHandle } from './particle-types';
import type { MaterialDescriptor } from './render/material-registry';
import type { BloomConfig } from './render/passes/bloom-pass';
import type { OutlineOptions, Renderer } from './renderer';
import type {
  CameraViewport,
  DynamicTextureSource,
  LoadTextureOptions,
  MeshData,
  MeshHandle,
  PostProcessingOptions,
  TextureHandle,
  TextureRegion,
} from './types';
import type { GPURenderState } from './worker-bridge';

export type WorkerErrorKind = 'crash' | 'timeout' | 'wasm-trap' | 'message-error';

export interface WorkerErrorEvent {
  readonly workerId: 1 | 2;
  readonly kind: WorkerErrorKind;
  readonly message: string;
  readonly mode: string;
  readonly willRecover: boolean;
}

export interface WorkerRecoveredEvent {
  readonly workerId: 1 | 2;
  readonly strategy: 'restart' | 'degrade';
  readonly fromMode: string;
  readonly toMode: string;
  readonly restoredFrom: 'snapshot' | 'shadow' | 'empty';
  readonly attempt: number;
}

export interface DeviceRecoveredEvent {
  readonly ok: boolean;
  readonly attempt: number;
  readonly mode: string;
  readonly texturesRestored: number;
  readonly textureRemap: readonly (readonly [number, number])[];
  readonly error?: string;
}

const WASM_TRAP_RE = /unreachable|memory access out of bounds|RuntimeError|WasmPanic|panicked/i;

export function classifyWorkerError(message: string, fallback: WorkerErrorKind = 'crash'): WorkerErrorKind {
  return WASM_TRAP_RE.test(message) ? 'wasm-trap' : fallback;
}

/**
 * Reconstruct a minimal ECS world inside `producer` from a CPU `GPURenderState`
 * shadow snapshot when no binary WASM snapshot checkpoint is available.
 */
export function reconstructWorldFromShadow(
  state: GPURenderState,
  producer: BackpressuredProducer,
): number {
  const count = Math.max(0, state.entityCount | 0);
  const { transforms, renderMeta, texIndices, primParams, entityIds } = state;

  if (Number.isFinite(state.ambientR) && Number.isFinite(state.ambientG) && Number.isFinite(state.ambientB)) {
    producer.setAmbientLight?.(
      state.ambientR,
      state.ambientG,
      state.ambientB,
      Number.isFinite(state.ambientIntensity) ? state.ambientIntensity : 1,
    );
  }
  if (typeof state.lightingBackend === 'number' && Number.isFinite(state.lightingBackend)) {
    producer.setLightingBackend?.(state.lightingBackend);
  }

  let restored = 0;
  for (let i = 0; i < count; i++) {
    const id = entityIds[i] >>> 0;
    if (id === 0) continue;

    const mBase = i * 16;
    const tx = transforms[mBase + 12];
    const ty = transforms[mBase + 13];
    const tz = transforms[mBase + 14];
    const sx = Math.hypot(transforms[mBase + 0], transforms[mBase + 1], transforms[mBase + 2]) || 1;
    const sy = Math.hypot(transforms[mBase + 4], transforms[mBase + 5], transforms[mBase + 6]) || 1;
    const sz = Math.hypot(transforms[mBase + 8], transforms[mBase + 9], transforms[mBase + 10]) || 1;
    const rotZ = Math.atan2(transforms[mBase + 1], transforms[mBase + 0]);

    const meshHandle = renderMeta[i * 2] >>> 0;
    const primWord = renderMeta[i * 2 + 1] >>> 0;
    const primType = primWord & 0xFF;
    const isTransparent = ((primWord >> 8) & 1) !== 0;
    const isHidden = ((primWord >> 9) & 1) !== 0;
    const is2D = Math.abs(tz) < 1e-6 && Math.abs(sz - 1) < 1e-6;

    producer.spawnEntity(id, is2D);
    producer.setPosition(id, tx, ty, is2D ? 0 : tz);
    if (is2D && tz !== 0) {
      producer.setDepth(id, tz);
    }
    producer.setScale(id, sx, sy, sz);
    if (Math.abs(rotZ) > 1e-6) {
      producer.setRotation2D(id, rotZ);
    }
    if (primType !== 0) {
      producer.setRenderPrimitive(id, primType);
    }
    if (meshHandle !== 0) {
      producer.setMeshHandle(id, meshHandle);
    }
    if (isTransparent) {
      producer.setTransparent(id, 1);
    }
    if (isHidden) {
      producer.setVisible(id, false);
    }
    const texIdx = texIndices[i] >>> 0;
    if (texIdx !== 0) {
      producer.setTextureLayer(id, texIdx);
    }

    const pBase = i * 8;
    const p0 = primParams[pBase + 0];
    const p1 = primParams[pBase + 1];
    const p2 = primParams[pBase + 2];
    const p3 = primParams[pBase + 3];
    if (p0 !== 0 || p1 !== 0 || p2 !== 0 || p3 !== 0) {
      producer.setPrimParams0(id, p0, p1, p2, p3);
    }
    const p4 = primParams[pBase + 4];
    const p5 = primParams[pBase + 5];
    const p6 = primParams[pBase + 6];
    const p7 = primParams[pBase + 7];
    if (p4 !== 0 || p5 !== 0 || p6 !== 0 || p7 !== 0) {
      producer.setPrimParams1(id, p4, p5, p6, p7);
    }
    restored++;
  }

  producer.flush();
  return restored;
}

/**
 * Replace a canvas whose control was irreversibly transferred to an OffscreenCanvas
 * (Mode A) with a matching DOM `<canvas>` clone so Mode B/C can acquire a new context.
 */
export function cloneCanvasForFallback(oldCanvas: HTMLCanvasElement): HTMLCanvasElement {
  const parent = oldCanvas.parentNode;
  if (!parent || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return oldCanvas;
  }
  const next = document.createElement('canvas');
  next.width = oldCanvas.width;
  next.height = oldCanvas.height;
  if (oldCanvas.id) next.id = oldCanvas.id;
  if (oldCanvas.className) next.className = oldCanvas.className;
  if (oldCanvas.style?.cssText) next.style.cssText = oldCanvas.style.cssText;
  if (typeof oldCanvas.tabIndex === 'number') next.tabIndex = oldCanvas.tabIndex;
  if (oldCanvas.attributes) {
    for (let i = 0; i < oldCanvas.attributes.length; i++) {
      const attr = oldCanvas.attributes[i];
      if (attr.name.startsWith('data-') || attr.name.startsWith('aria-')) {
        next.setAttribute(attr.name, attr.value);
      }
    }
  }
  parent.replaceChild(next, oldCanvas);
  return next;
}

export interface JournalTextureRecord {
  readonly url: string;
  readonly opts?: LoadTextureOptions;
}

export interface JournalDynamicTextureRecord {
  readonly width: number;
  readonly height: number;
  readonly opts?: LoadTextureOptions;
  lastSource?: DynamicTextureSource;
  lastRegion?: TextureRegion;
}

export interface JournalParticleRecord {
  config: ParticleEmitterConfig;
  readonly entityId?: number;
  paused: boolean;
  stopped: boolean;
}

/**
 * Lightweight main-thread journal of GPU-side mutations so transparent
 * `device.lost` recovery (C9.3) can faithfully rebuild all GPU state.
 */
export class GpuStateJournal {
  readonly urlTextures = new Map<number, JournalTextureRecord>();
  readonly dynamicTextures = new Map<number, JournalDynamicTextureRecord>();
  readonly materials = new Map<number, MaterialDescriptor>();
  readonly materialUniforms = new Map<number, number[]>();
  readonly customPrimitives = new Map<number, string>();
  readonly meshes = new Map<number, MeshData>();
  readonly customPostPasses = new Map<string, { wgslSource: string; uniforms?: number[] }>();
  readonly shaderRecompiles = new Map<string, string>();
  readonly particles = new Map<ParticleHandle, JournalParticleRecord>();

  clearColor?: readonly [number, number, number, number];
  viewports?: readonly CameraViewport[] | null;
  msaa?: 1 | 4;
  lightingQuality?: LightingQuality;
  postProcessing?: PostProcessingOptions;
  bloom: { enabled: boolean; config?: BloomConfig } = { enabled: false };
  outlines: { enabled: boolean; options?: OutlineOptions } = { enabled: false };
  gpuProfilingEnabled = false;

  recordUrlTexture(handle: number, url: string, opts?: LoadTextureOptions): void {
    this.urlTextures.set(handle >>> 0, { url, ...(opts ? { opts: { ...opts } } : {}) });
  }

  deleteTexture(handle: number): void {
    const k = handle >>> 0;
    this.urlTextures.delete(k);
    this.dynamicTextures.delete(k);
  }

  recordDynamicTexture(handle: number, width: number, height: number, opts?: LoadTextureOptions): void {
    this.dynamicTextures.set(handle >>> 0, { width, height, ...(opts ? { opts: { ...opts } } : {}) });
  }

  recordDynamicTextureUpdate(handle: number, source: DynamicTextureSource, region?: TextureRegion): void {
    const entry = this.dynamicTextures.get(handle >>> 0);
    if (!entry) return;
    if (source instanceof Uint8Array || source instanceof Uint8ClampedArray) {
      entry.lastSource = source.slice();
    } else {
      entry.lastSource = source;
    }
    entry.lastRegion = region ? { ...region } : undefined;
  }

  recordMaterial(id: number, descriptor: MaterialDescriptor): void {
    this.materials.set(id, { ...descriptor });
    if (descriptor.uniforms) {
      this.materialUniforms.set(id, Array.from(descriptor.uniforms));
    }
  }

  recordMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]): void {
    this.materialUniforms.set(id, Array.from(uniforms));
  }

  deleteMaterial(id: number): void {
    this.materials.delete(id);
    this.materialUniforms.delete(id);
  }

  recordMesh(handle: number, data: MeshData): void {
    this.meshes.set(handle, {
      vertices: data.vertices.slice(),
      indices: data.indices instanceof Uint32Array ? data.indices.slice() : data.indices.slice(),
    });
  }

  deleteMesh(handle: number): void {
    this.meshes.delete(handle);
  }

  recordPostProcess(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void {
    this.customPostPasses.set(name, {
      wgslSource,
      ...(uniforms ? { uniforms: Array.from(uniforms) } : {}),
    });
  }

  recordPostProcessUniforms(name: string, uniforms: Float32Array | readonly number[]): void {
    const entry = this.customPostPasses.get(name);
    if (entry) entry.uniforms = Array.from(uniforms);
  }

  deletePostProcess(name: string): void {
    this.customPostPasses.delete(name);
  }

  recordParticle(handle: ParticleHandle, config: ParticleEmitterConfig, entityId?: number): void {
    this.particles.set(handle, {
      config: { ...config },
      ...(entityId !== undefined ? { entityId } : {}),
      paused: false,
      stopped: false,
    });
  }

  updateParticle(handle: ParticleHandle, partial: Partial<ParticleEmitterConfig>): void {
    const entry = this.particles.get(handle);
    if (entry) entry.config = { ...entry.config, ...partial };
  }

  controlParticle(handle: ParticleHandle, action: 'pause' | 'resume' | 'stop'): void {
    const entry = this.particles.get(handle);
    if (!entry) return;
    if (action === 'pause') entry.paused = true;
    else if (action === 'resume') {
      entry.paused = false;
      entry.stopped = false;
    } else if (action === 'stop') {
      entry.stopped = true;
    }
  }

  deleteParticle(handle: ParticleHandle): void {
    this.particles.delete(handle);
  }

  clear(): void {
    this.urlTextures.clear();
    this.dynamicTextures.clear();
    this.materials.clear();
    this.materialUniforms.clear();
    this.customPrimitives.clear();
    this.meshes.clear();
    this.customPostPasses.clear();
    this.shaderRecompiles.clear();
    this.particles.clear();
    this.clearColor = undefined;
    this.viewports = undefined;
    this.msaa = undefined;
    this.lightingQuality = undefined;
    this.postProcessing = undefined;
    this.bloom = { enabled: false };
    this.outlines = { enabled: false };
    this.gpuProfilingEnabled = false;
  }
}

export interface ReplayJournalResult {
  readonly texturesRestored: number;
  readonly textureRemap: Array<[number, number]>;
}

/**
 * Replay all journaled GPU state onto a freshly acquired main-thread `Renderer`.
 */
export async function replayGpuJournalToRenderer(
  journal: GpuStateJournal,
  renderer: Renderer,
  selectedEntities?: ReadonlyArray<number | readonly [number, number]>,
): Promise<ReplayJournalResult> {
  const textureRemap: Array<[number, number]> = [];
  let texturesRestored = 0;

  // 1. Scene-level settings
  if (journal.clearColor) {
    renderer.setClearColor?.(
      journal.clearColor[0],
      journal.clearColor[1],
      journal.clearColor[2],
      journal.clearColor[3],
    );
  }
  if (journal.viewports !== undefined) {
    if (journal.viewports && journal.viewports.length > 0) {
      renderer.setViewports?.(journal.viewports);
    } else {
      renderer.clearViewports?.();
    }
  }
  if (journal.msaa !== undefined) {
    renderer.setMsaa?.(journal.msaa);
  }
  if (journal.lightingQuality) {
    renderer.setLightingQuality(journal.lightingQuality);
  }
  if (journal.postProcessing) {
    renderer.setPostProcessing(journal.postProcessing);
  }

  // 2. Textures (URL + dynamic)
  const tm = renderer.textureManager;
  if (tm) {
    for (const [oldHandle, rec] of journal.urlTextures) {
      try {
        const nextHandle = await tm.loadTexture(rec.url, rec.opts);
        const nextNum = Number(nextHandle) >>> 0;
        texturesRestored++;
        if (nextNum !== oldHandle) {
          textureRemap.push([oldHandle, nextNum]);
        }
      } catch {
        // Skip unreachable assets so recovery completes for everything else.
      }
    }
    for (const [oldHandle, rec] of journal.dynamicTextures) {
      try {
        const nextHandle = tm.createDynamicTexture(rec.width, rec.height, rec.opts);
        const nextNum = Number(nextHandle) >>> 0;
        if (rec.lastSource) {
          try { tm.updateTexture(nextHandle, rec.lastSource, rec.lastRegion); } catch {}
        }
        texturesRestored++;
        if (nextNum !== oldHandle) {
          textureRemap.push([oldHandle, nextNum]);
        }
      } catch {
        // Best-effort restore.
      }
    }
  }

  // Apply remap onto journal keys so subsequent recoveries track current handles.
  if (textureRemap.length > 0) {
    const remapMap = new Map(textureRemap);
    const nextUrl = new Map<number, JournalTextureRecord>();
    for (const [k, v] of journal.urlTextures) nextUrl.set(remapMap.get(k) ?? k, v);
    journal.urlTextures.clear();
    for (const [k, v] of nextUrl) journal.urlTextures.set(k, v);

    const nextDyn = new Map<number, JournalDynamicTextureRecord>();
    for (const [k, v] of journal.dynamicTextures) nextDyn.set(remapMap.get(k) ?? k, v);
    journal.dynamicTextures.clear();
    for (const [k, v] of nextDyn) journal.dynamicTextures.set(k, v);
  }

  // 3. Meshes, materials, custom primitives, custom post-process, shader recompiles
  for (const [handle, data] of journal.meshes) {
    renderer.createMesh?.(data, handle as MeshHandle);
  }
  const texRemapMap = new Map(textureRemap);
  for (const [id, desc] of journal.materials) {
    const remappedTex = desc.texture !== undefined && desc.texture !== null
      ? ((texRemapMap.get(Number(desc.texture) >>> 0) ?? desc.texture) as TextureHandle)
      : desc.texture;
    const uniforms = journal.materialUniforms.get(id) ?? desc.uniforms;
    renderer.registerMaterial?.(id, {
      ...desc,
      ...(remappedTex !== undefined ? { texture: remappedTex } : {}),
      ...(uniforms !== undefined ? { uniforms } : {}),
    });
  }
  for (const [typeId, wgsl] of journal.customPrimitives) {
    renderer.registerPrimitiveType?.(typeId, wgsl);
  }
  for (const [name, fx] of journal.customPostPasses) {
    renderer.addPostProcessPass?.(name, fx.wgslSource, fx.uniforms);
  }
  for (const [passName, code] of journal.shaderRecompiles) {
    renderer.recompileShader(passName, code);
  }

  // 4. Bloom, outlines, selection
  if (journal.bloom.enabled) {
    renderer.enableBloom(journal.bloom.config);
  }
  if (journal.outlines.enabled && journal.outlines.options) {
    renderer.enableOutlines(journal.outlines.options);
  }
  if (selectedEntities && selectedEntities.length > 0 && renderer.selectionManager) {
    for (const entry of selectedEntities) {
      if (typeof entry === 'number') {
        renderer.selectionManager.select(entry);
      } else {
        renderer.selectionManager.select(entry[0], entry[1]);
      }
    }
  }

  // 5. Particles
  const ps = renderer.particleSystem as {
    createEmitter?: (cfg: ParticleEmitterConfig, entityId?: number) => ParticleHandle;
    createEmitterWithHandle?: (h: ParticleHandle, cfg: ParticleEmitterConfig, entityId?: number) => ParticleHandle;
    pauseEmitter?: (h: ParticleHandle) => void;
    stopEmitter?: (h: ParticleHandle) => void;
  } | undefined;
  if (ps) {
    for (const [handle, rec] of journal.particles) {
      if (typeof ps.createEmitterWithHandle === 'function') {
        ps.createEmitterWithHandle(handle, rec.config, rec.entityId);
      } else if (typeof ps.createEmitter === 'function') {
        ps.createEmitter(rec.config, rec.entityId);
      }
      if (rec.paused) ps.pauseEmitter?.(handle);
      if (rec.stopped) ps.stopEmitter?.(handle);
    }
  }

  // 6. GPU profiling
  if (journal.gpuProfilingEnabled) {
    renderer.enableGpuProfiling?.();
  }

  return { texturesRestored, textureRemap };
}
