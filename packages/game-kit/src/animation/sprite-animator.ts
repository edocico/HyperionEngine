import { computeTrimOffset, type AtlasFrame, type SpriteAtlasData, type UvRect } from '../parsers';

/** Playback mode for a {@link SpriteAnimationClip}. */
export type SpritePlaybackMode = 'loop' | 'once' | 'pingpong' | 'reverse' | 'pingpong_reverse';

/** Single frame inside a {@link SpriteAnimationClip}. */
export interface SpriteAnimationFrame {
  readonly uvRect: UvRect;
  readonly durationMs: number;
  readonly event?: string;
  readonly rotated?: boolean;
  readonly trimmed?: boolean;
  readonly trimOffsetX?: number;
  readonly trimOffsetY?: number;
  readonly width?: number;
  readonly height?: number;
}

/** Named animation clip played by {@link SpriteAnimator}. */
export interface SpriteAnimationClip {
  readonly name: string;
  readonly frames: readonly SpriteAnimationFrame[];
  readonly mode?: SpritePlaybackMode;
  /** Optional finite repeat count (`1` = play once, `undefined` = infinite for looping modes). */
  readonly repeat?: number;
}

/** Structural entity adapter compatible with Hyperion `EntityHandle`. */
export interface SpriteEntityLike {
  uvRect(u0: number, v0: number, u1: number, v1: number): unknown;
  rotation?(radians: number): unknown;
  scale?(sx: number, sy: number, sz?: number): unknown;
  position?(x: number, y: number, z?: number): unknown;
}

/** Options when applying the current sprite frame to an entity. */
export interface SpriteApplyOptions {
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly baseRotation?: number;
  readonly applyScale?: boolean;
  readonly pixelsPerUnit?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
}

function atlasFrameToAnimFrame(frame: AtlasFrame): SpriteAnimationFrame {
  const [tx, ty] = computeTrimOffset(frame);
  return {
    uvRect: frame.uvRect,
    durationMs: frame.durationMs,
    rotated: frame.rotated,
    trimmed: frame.trimmed,
    trimOffsetX: tx,
    trimOffsetY: ty,
    width: frame.frame.w,
    height: frame.frame.h,
  };
}

/**
 * Convert Aseprite `tags` or PixiJS `animations` from a parsed atlas into ready
 * {@link SpriteAnimationClip} definitions.
 */
export function clipsFromAtlas(
  atlas: SpriteAtlasData,
  opts: { readonly defaultFps?: number } = {},
): SpriteAnimationClip[] {
  const clips: SpriteAnimationClip[] = [];
  const defaultDurMs = opts.defaultFps && opts.defaultFps > 0 ? 1000 / opts.defaultFps : undefined;

  if (atlas.tags.length > 0) {
    for (const tag of atlas.tags) {
      const frames: SpriteAnimationFrame[] = [];
      const from = Math.max(0, Math.min(tag.from, atlas.frameList.length - 1));
      const to = Math.max(from, Math.min(tag.to, atlas.frameList.length - 1));
      for (let i = from; i <= to; i++) {
        const af = atlas.frameList[i];
        const f = atlasFrameToAnimFrame(af);
        frames.push(defaultDurMs ? { ...f, durationMs: defaultDurMs } : f);
      }
      const mode: SpritePlaybackMode = tag.repeat === 1 && tag.direction === 'forward'
        ? 'once'
        : tag.direction === 'forward'
          ? 'loop'
          : tag.direction;
      clips.push({
        name: tag.name,
        frames,
        mode,
        repeat: tag.repeat,
      });
    }
    return clips;
  }

  if (atlas.animations.size > 0) {
    for (const [name, frameNames] of atlas.animations.entries()) {
      clips.push(
        clipFromFrameNames(atlas, name, frameNames, {
          durationMs: defaultDurMs,
        }),
      );
    }
  }
  return clips;
}

/** Build a clip from named frames inside a {@link SpriteAtlasData}. */
export function clipFromFrameNames(
  atlas: SpriteAtlasData,
  name: string,
  frameNames: readonly string[],
  opts: {
    readonly durationMs?: number;
    readonly mode?: SpritePlaybackMode;
    readonly repeat?: number;
    readonly events?: Readonly<Record<number, string>>;
  } = {},
): SpriteAnimationClip {
  const frames: SpriteAnimationFrame[] = [];
  for (let i = 0; i < frameNames.length; i++) {
    const af = atlas.frames.get(frameNames[i]);
    if (!af) {
      throw new Error(`Frame '${frameNames[i]}' not found in atlas for clip '${name}'`);
    }
    const base = atlasFrameToAnimFrame(af);
    frames.push({
      ...base,
      durationMs: opts.durationMs ?? base.durationMs,
      event: opts.events?.[i],
    });
  }
  return {
    name,
    frames,
    mode: opts.mode ?? 'loop',
    repeat: opts.repeat,
  };
}

/** Build a clip directly from a uniform `cols × rows` sprite sheet grid. */
export function clipFromGrid(
  name: string,
  cols: number,
  rows: number,
  indices: readonly number[],
  opts: {
    readonly durationMs?: number;
    readonly mode?: SpritePlaybackMode;
    readonly repeat?: number;
    readonly events?: Readonly<Record<number, string>>;
    readonly baseRect?: UvRect;
  } = {},
): SpriteAnimationClip {
  const dur = opts.durationMs ?? 100;
  const br = opts.baseRect;
  const bu0 = br ? br[0] : 0;
  const bv0 = br ? br[1] : 0;
  const bw = br ? br[2] - br[0] : 1;
  const bh = br ? br[3] - br[1] : 1;

  const frames: SpriteAnimationFrame[] = indices.map((idx, i) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const u0 = bu0 + (col / cols) * bw;
    const v0 = bv0 + (row / rows) * bh;
    const u1 = bu0 + ((col + 1) / cols) * bw;
    const v1 = bv0 + ((row + 1) / rows) * bh;
    return {
      uvRect: [u0, v0, u1, v1],
      durationMs: dur,
      event: opts.events?.[i],
    };
  });
  return {
    name,
    frames,
    mode: opts.mode ?? 'loop',
    repeat: opts.repeat,
  };
}

/**
 * Zero-alloc per-tick sprite frame animator with loop/once/reverse/pingpong/pingpong_reverse,
 * finite repeat counts, per-frame events, and rotated/trimmed TexturePacker support.
 */
export class SpriteAnimator {
  private readonly clips = new Map<string, SpriteAnimationClip>();
  private readonly frameListeners: Array<(frameIndex: number, frame: SpriteAnimationFrame, clipName: string) => void> = [];
  private readonly eventListeners: Array<(eventName: string, frameIndex: number, clipName: string) => void> = [];
  private readonly loopListeners: Array<(loopCount: number, clipName: string) => void> = [];
  private readonly completeListeners: Array<(clipName: string) => void> = [];

  private clip: SpriteAnimationClip | null = null;
  private mode: SpritePlaybackMode = 'loop';
  private _frameIndex = 0;
  private dir = 1;
  private elapsedMs = 0;
  private totalClipMs = 0;
  private totalDurationMs = 0;
  private _speed = 1;
  private _playing = false;
  private _paused = false;
  private _finished = false;
  private _loopCount = 0;

  private boundEntity: SpriteEntityLike | null = null;
  private boundOpts: SpriteApplyOptions = {};

  get currentClip(): string | null { return this.clip?.name ?? null; }
  get frameIndex(): number { return this._frameIndex; }
  get currentFrame(): SpriteAnimationFrame | null {
    return this.clip && this.clip.frames.length > 0 ? this.clip.frames[this._frameIndex] : null;
  }
  get playing(): boolean { return this._playing; }
  get paused(): boolean { return this._paused; }
  get finished(): boolean { return this._finished; }
  get loopCount(): number { return this._loopCount; }
  get speed(): number { return this._speed; }

  get normalizedTime(): number {
    if (!this.clip || this.totalDurationMs <= 0) return 0;
    const t = this.totalClipMs / this.totalDurationMs;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  }

  addClip(clip: SpriteAnimationClip): this {
    this.clips.set(clip.name, clip);
    return this;
  }

  addClips(clips: readonly SpriteAnimationClip[]): this {
    for (let i = 0; i < clips.length; i++) this.clips.set(clips[i].name, clips[i]);
    return this;
  }

  hasClip(name: string): boolean {
    return this.clips.has(name);
  }

  getClip(name: string): SpriteAnimationClip | undefined {
    return this.clips.get(name);
  }

  bind(entity: SpriteEntityLike, opts: SpriteApplyOptions = {}): this {
    this.boundEntity = entity;
    this.boundOpts = opts;
    if (this.clip) this.applyTo(entity, opts);
    return this;
  }

  setApplyOptions(opts: SpriteApplyOptions): this {
    this.boundOpts = opts;
    return this;
  }

  unbind(): this {
    this.boundEntity = null;
    return this;
  }

  play(name: string, opts: { readonly restart?: boolean; readonly speed?: number } = {}): this {
    const next = this.clips.get(name);
    if (!next) {
      throw new Error(`SpriteAnimator: unknown clip '${name}'`);
    }
    if (opts.speed !== undefined) this._speed = opts.speed;
    if (!opts.restart && this.clip === next && this._playing && !this._finished) {
      this._paused = false;
      return this;
    }

    this.clip = next;
    this.mode = next.mode ?? 'loop';
    this.elapsedMs = 0;
    this.totalClipMs = 0;
    this._loopCount = 0;
    this._finished = false;
    this._paused = false;
    this._playing = next.frames.length > 0;

    let sum = 0;
    for (let i = 0; i < next.frames.length; i++) sum += Math.max(1, next.frames[i].durationMs);
    this.totalDurationMs = sum;

    if (this.mode === 'reverse' || this.mode === 'pingpong_reverse') {
      this._frameIndex = Math.max(0, next.frames.length - 1);
      this.dir = -1;
    } else {
      this._frameIndex = 0;
      this.dir = 1;
    }

    if (this.boundEntity && next.frames.length > 0) {
      this.applyTo(this.boundEntity, this.boundOpts);
    }
    return this;
  }

  stop(): this {
    this._playing = false;
    this._paused = false;
    this.elapsedMs = 0;
    this.totalClipMs = 0;
    return this;
  }

  pause(): this {
    this._paused = true;
    return this;
  }

  resume(): this {
    this._paused = false;
    return this;
  }

  setSpeed(speed: number): this {
    this._speed = speed;
    return this;
  }

  setFrame(index: number): this {
    if (!this.clip || this.clip.frames.length === 0) return this;
    this._frameIndex = Math.max(0, Math.min(index, this.clip.frames.length - 1));
    this.elapsedMs = 0;
    const frame = this.clip.frames[this._frameIndex];
    if (this.boundEntity) this.applyTo(this.boundEntity, this.boundOpts);
    this.emitFrame(frame);
    return this;
  }

  onFrame(fn: (frameIndex: number, frame: SpriteAnimationFrame, clipName: string) => void): () => void {
    this.frameListeners.push(fn);
    return () => {
      const idx = this.frameListeners.indexOf(fn);
      if (idx >= 0) this.frameListeners.splice(idx, 1);
    };
  }

  onEvent(fn: (eventName: string, frameIndex: number, clipName: string) => void): () => void {
    this.eventListeners.push(fn);
    return () => {
      const idx = this.eventListeners.indexOf(fn);
      if (idx >= 0) this.eventListeners.splice(idx, 1);
    };
  }

  onLoop(fn: (loopCount: number, clipName: string) => void): () => void {
    this.loopListeners.push(fn);
    return () => {
      const idx = this.loopListeners.indexOf(fn);
      if (idx >= 0) this.loopListeners.splice(idx, 1);
    };
  }

  onComplete(fn: (clipName: string) => void): () => void {
    this.completeListeners.push(fn);
    return () => {
      const idx = this.completeListeners.indexOf(fn);
      if (idx >= 0) this.completeListeners.splice(idx, 1);
    };
  }

  /** Advance animation by `dtSeconds`. Returns `true` when the active frame changed. */
  update(dtSeconds: number): boolean {
    const clip = this.clip;
    if (!clip || !this._playing || this._paused || this._finished) return false;
    const frames = clip.frames;
    const n = frames.length;
    if (n === 0) return false;

    const deltaMs = dtSeconds * 1000 * Math.abs(this._speed);
    if (deltaMs <= 0) return false;

    this.elapsedMs += deltaMs;
    this.totalClipMs += deltaMs;
    let changed = false;

    // Guard against degenerate zero/negative durations while firing every intermediate event
    let safety = 0;
    while (this._playing && !this._finished && safety < 256) {
      safety++;
      const curDur = Math.max(1, frames[this._frameIndex].durationMs);
      if (this.elapsedMs + 1e-6 < curDur) break;
      this.elapsedMs -= curDur;

      let looped = false;
      let completed = false;
      let nextIdx = this._frameIndex;

      if (n === 1) {
        if (this.mode === 'once' || clip.repeat === 1) {
          completed = true;
        } else {
          this._loopCount++;
          looped = true;
          if (clip.repeat !== undefined && this._loopCount >= clip.repeat) {
            completed = true;
          }
        }
      } else if (this.mode === 'once') {
        if (this._frameIndex < n - 1) {
          nextIdx = this._frameIndex + 1;
        } else {
          completed = true;
        }
      } else if (this.mode === 'loop') {
        if (this._frameIndex < n - 1) {
          nextIdx = this._frameIndex + 1;
        } else {
          this._loopCount++;
          if (clip.repeat !== undefined && this._loopCount >= clip.repeat) {
            completed = true;
          } else {
            nextIdx = 0;
            this.totalClipMs = this.elapsedMs;
            looped = true;
          }
        }
      } else if (this.mode === 'reverse') {
        if (this._frameIndex > 0) {
          nextIdx = this._frameIndex - 1;
        } else {
          this._loopCount++;
          if (clip.repeat !== undefined && this._loopCount >= clip.repeat) {
            completed = true;
          } else {
            nextIdx = n - 1;
            this.totalClipMs = this.elapsedMs;
            looped = true;
          }
        }
      } else if (this.mode === 'pingpong') {
        const candidate = this._frameIndex + this.dir;
        if (candidate >= n) {
          this.dir = -1;
          nextIdx = n - 2;
        } else if (candidate < 0) {
          this._loopCount++;
          if (clip.repeat !== undefined && this._loopCount >= clip.repeat) {
            completed = true;
          } else {
            this.dir = 1;
            nextIdx = 1;
            this.totalClipMs = this.elapsedMs;
            looped = true;
          }
        } else {
          nextIdx = candidate;
        }
      } else {
        // pingpong_reverse
        const candidate = this._frameIndex + this.dir;
        if (candidate < 0) {
          this.dir = 1;
          nextIdx = 1;
        } else if (candidate >= n) {
          this._loopCount++;
          if (clip.repeat !== undefined && this._loopCount >= clip.repeat) {
            completed = true;
          } else {
            this.dir = -1;
            nextIdx = n - 2;
            this.totalClipMs = this.elapsedMs;
            looped = true;
          }
        } else {
          nextIdx = candidate;
        }
      }

      if (completed) {
        this._finished = true;
        this._playing = false;
        this.totalClipMs = this.totalDurationMs;
        this.emitComplete();
        break;
      }

      if (looped) {
        this.emitLoop();
      }

      this._frameIndex = nextIdx;
      changed = true;
      this.emitFrame(frames[nextIdx]);
    }

    if (changed && this.boundEntity) {
      this.applyTo(this.boundEntity, this.boundOpts);
    }
    return changed;
  }

  /** Apply current frame UV (and optional flip/rotated/scale) to a Hyperion entity. */
  applyTo(entity: SpriteEntityLike, opts: SpriteApplyOptions = {}): void {
    const frame = this.currentFrame;
    if (!frame) return;
    const [u0, v0, u1, v1] = frame.uvRect;
    const fx = opts.flipX ? -1 : 1;
    const fy = opts.flipY ? -1 : 1;
    entity.uvRect(
      fx < 0 ? u1 : u0,
      fy < 0 ? v1 : v0,
      fx < 0 ? u0 : u1,
      fy < 0 ? v0 : v1,
    );
    if (entity.rotation && (frame.rotated || opts.baseRotation !== undefined)) {
      const base = opts.baseRotation ?? 0;
      entity.rotation(frame.rotated ? base - Math.PI * 0.5 : base);
    }
    if (opts.applyScale && entity.scale && frame.width && frame.height) {
      const ppu = opts.pixelsPerUnit ?? 1;
      const sx = (opts.scaleX ?? 1) / ppu;
      const sy = (opts.scaleY ?? 1) / ppu;
      if (frame.rotated) {
        entity.scale(frame.height * sx, frame.width * sy);
      } else {
        entity.scale(frame.width * sx, frame.height * sy);
      }
    }
  }

  private emitFrame(frame: SpriteAnimationFrame): void {
    const clipName = this.clip?.name ?? '';
    for (let i = 0; i < this.frameListeners.length; i++) {
      this.frameListeners[i](this._frameIndex, frame, clipName);
    }
    if (frame.event) {
      for (let i = 0; i < this.eventListeners.length; i++) {
        this.eventListeners[i](frame.event, this._frameIndex, clipName);
      }
    }
  }

  private emitLoop(): void {
    const clipName = this.clip?.name ?? '';
    for (let i = 0; i < this.loopListeners.length; i++) {
      this.loopListeners[i](this._loopCount, clipName);
    }
  }

  private emitComplete(): void {
    const clipName = this.clip?.name ?? '';
    for (let i = 0; i < this.completeListeners.length; i++) {
      this.completeListeners[i](clipName);
    }
  }
}
