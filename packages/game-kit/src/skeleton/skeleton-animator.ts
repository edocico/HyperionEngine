import { cubicBezier } from '../timing';
import { lerpAngle, type Skeleton, type SkeletonPose } from './skeleton';

export interface SkeletonKeyframe {
  readonly time: number;
  readonly value: number;
  readonly interp?: 'linear' | 'step' | 'bezier';
  readonly bezier?: readonly [number, number, number, number];
}

export type BoneTrackProperty = 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY';

export interface BoneTrack {
  readonly bone: string;
  readonly property: BoneTrackProperty;
  readonly keys: readonly SkeletonKeyframe[];
}

export interface SkeletonClipEvent {
  readonly time: number;
  readonly name: string;
}

export interface SkeletonAnimationClip {
  readonly name: string;
  readonly duration: number;
  readonly loop?: boolean;
  readonly tracks: readonly BoneTrack[];
  readonly events?: readonly SkeletonClipEvent[];
}

interface CompiledTrack {
  readonly boneIdx: number;
  readonly property: BoneTrackProperty;
  readonly keys: readonly SkeletonKeyframe[];
  readonly bezierFns: Array<((t: number) => number) | null>;
}

interface CompiledClip {
  readonly def: SkeletonAnimationClip;
  readonly tracks: readonly CompiledTrack[];
}

function sampleTrack(track: CompiledTrack, time: number): number {
  const keys = track.keys;
  const n = keys.length;
  if (n === 0) return 0;
  if (n === 1 || time <= keys[0].time) return keys[0].value;
  if (time >= keys[n - 1].time) return keys[n - 1].value;

  let lo = 0;
  for (let i = 0; i < n - 1; i++) {
    if (time >= keys[i].time && time <= keys[i + 1].time) {
      lo = i;
      break;
    }
  }
  const k0 = keys[lo];
  const k1 = keys[lo + 1];
  if (k0.interp === 'step') return k0.value;

  const span = Math.max(1e-6, k1.time - k0.time);
  let t = (time - k0.time) / span;
  const bez = track.bezierFns[lo];
  if (bez) t = bez(t);

  if (track.property === 'rotation') {
    return lerpAngle(k0.value, k1.value, t);
  }
  return k0.value + (k1.value - k0.value) * t;
}

/**
 * 2D skeletal animation player with shortest-angle rotation interpolation,
 * crossfade blending, loop/once modes, speed control, and timeline events.
 */
export class SkeletonAnimator {
  readonly skeleton: Skeleton;
  readonly pose: SkeletonPose;
  private readonly clips = new Map<string, CompiledClip>();
  private readonly eventListeners: Array<(eventName: string, clipName: string) => void> = [];

  private current: CompiledClip | null = null;
  private currentTime = 0;
  private prev: CompiledClip | null = null;
  private prevTime = 0;
  private fadeDuration = 0;
  private fadeElapsed = 0;
  private _speed = 1;
  private _paused = false;

  // Scratch buffers for zero-alloc crossfade blending
  private readonly prevX: Float32Array;
  private readonly prevY: Float32Array;
  private readonly prevRot: Float32Array;
  private readonly prevSx: Float32Array;
  private readonly prevSy: Float32Array;

  constructor(skeleton: Skeleton, pose: SkeletonPose) {
    this.skeleton = skeleton;
    this.pose = pose;
    const n = skeleton.boneCount;
    this.prevX = new Float32Array(n);
    this.prevY = new Float32Array(n);
    this.prevRot = new Float32Array(n);
    this.prevSx = new Float32Array(n);
    this.prevSy = new Float32Array(n);
  }

  get currentClip(): string | null {
    return this.current?.def.name ?? null;
  }

  addClip(clip: SkeletonAnimationClip): this {
    const compiledTracks: CompiledTrack[] = [];
    for (let i = 0; i < clip.tracks.length; i++) {
      const tr = clip.tracks[i];
      const boneIdx = this.skeleton.nameToIndex.get(tr.bone);
      if (boneIdx === undefined) continue;
      const bezierFns = tr.keys.map((k) =>
        k.interp === 'bezier' && k.bezier
          ? cubicBezier(k.bezier[0], k.bezier[1], k.bezier[2], k.bezier[3])
          : null,
      );
      compiledTracks.push({
        boneIdx,
        property: tr.property,
        keys: tr.keys,
        bezierFns,
      });
    }
    this.clips.set(clip.name, { def: clip, tracks: compiledTracks });
    return this;
  }

  onEvent(fn: (eventName: string, clipName: string) => void): () => void {
    this.eventListeners.push(fn);
    return () => {
      const idx = this.eventListeners.indexOf(fn);
      if (idx >= 0) this.eventListeners.splice(idx, 1);
    };
  }

  play(name: string, opts: { readonly fadeDuration?: number; readonly restart?: boolean } = {}): this {
    const next = this.clips.get(name);
    if (!next) throw new Error(`SkeletonAnimator: unknown clip '${name}'`);
    if (!opts.restart && this.current === next) return this;

    const fade = Math.max(0, opts.fadeDuration ?? 0);
    if (fade > 0 && this.current) {
      this.prev = this.current;
      this.prevTime = this.currentTime;
      this.fadeDuration = fade;
      this.fadeElapsed = 0;
    } else {
      this.prev = null;
      this.fadeDuration = 0;
      this.fadeElapsed = 0;
    }
    this.current = next;
    this.currentTime = 0;
    this._paused = false;
    return this;
  }

  setSpeed(speed: number): this {
    this._speed = speed;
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

  update(dtSeconds: number): void {
    if (!this.current || this._paused) return;
    const dt = Math.max(0, dtSeconds) * this._speed;
    const oldTime = this.currentTime;
    const dur = Math.max(1e-6, this.current.def.duration);
    const loop = this.current.def.loop !== false;

    let nextTime = oldTime + dt;
    if (loop) {
      nextTime = nextTime % dur;
    } else if (nextTime > dur) {
      nextTime = dur;
    }

    // Fire events crossed in [oldTime, oldTime + dt]
    const evs = this.current.def.events;
    if (evs && evs.length > 0 && dt > 0) {
      for (let i = 0; i < evs.length; i++) {
        const ev = evs[i];
        const crossed = loop && nextTime < oldTime
          ? (ev.time > oldTime && ev.time <= dur) || (ev.time >= 0 && ev.time <= nextTime)
          : ev.time > oldTime && ev.time <= nextTime;
        if (crossed) {
          for (let j = 0; j < this.eventListeners.length; j++) {
            this.eventListeners[j](ev.name, this.current.def.name);
          }
        }
      }
    }

    this.currentTime = nextTime;

    // Evaluate crossfade blend if active
    let blend = 1;
    if (this.prev && this.fadeDuration > 0) {
      this.fadeElapsed += dt;
      this.prevTime = this.prev.def.loop !== false
        ? (this.prevTime + dt) % Math.max(1e-6, this.prev.def.duration)
        : Math.min(this.prev.def.duration, this.prevTime + dt);
      if (this.fadeElapsed >= this.fadeDuration) {
        this.prev = null;
        blend = 1;
      } else {
        blend = this.fadeElapsed / this.fadeDuration;
      }
    }

    const bones = this.skeleton.bones;
    if (this.prev && blend < 1) {
      // Evaluate previous clip into scratch arrays
      this.pose.resetToBindPose();
      this.applyClip(this.prev, this.prevTime);
      this.prevX.set(this.pose.localX);
      this.prevY.set(this.pose.localY);
      this.prevRot.set(this.pose.localRot);
      this.prevSx.set(this.pose.localScaleX);
      this.prevSy.set(this.pose.localScaleY);

      // Evaluate target clip then blend
      this.pose.resetToBindPose();
      this.applyClip(this.current, this.currentTime);
      for (let i = 0; i < bones.length; i++) {
        this.pose.localX[i] = this.prevX[i] + (this.pose.localX[i] - this.prevX[i]) * blend;
        this.pose.localY[i] = this.prevY[i] + (this.pose.localY[i] - this.prevY[i]) * blend;
        this.pose.localRot[i] = lerpAngle(this.prevRot[i], this.pose.localRot[i], blend);
        this.pose.localScaleX[i] = this.prevSx[i] + (this.pose.localScaleX[i] - this.prevSx[i]) * blend;
        this.pose.localScaleY[i] = this.prevSy[i] + (this.pose.localScaleY[i] - this.prevSy[i]) * blend;
      }
    } else {
      this.pose.resetToBindPose();
      this.applyClip(this.current, this.currentTime);
    }

    this.pose.updateWorldTransforms();
  }

  private applyClip(clip: CompiledClip, time: number): void {
    const tracks = clip.tracks;
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      const v = sampleTrack(tr, time);
      const b = tr.boneIdx;
      if (tr.property === 'x') this.pose.localX[b] = v;
      else if (tr.property === 'y') this.pose.localY[b] = v;
      else if (tr.property === 'rotation') this.pose.localRot[b] = v;
      else if (tr.property === 'scaleX') this.pose.localScaleX[b] = v;
      else this.pose.localScaleY[b] = v;
    }
  }
}
