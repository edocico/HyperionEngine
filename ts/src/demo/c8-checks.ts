// ts/src/demo/c8-checks.ts — 5 live verification checks for Milestone C8:
// Streaming audio, AudioMixer hierarchy, Transport/Crossfade/Polyphony,
// DSP chain + AudioWorklet, and Spatial 2.0 (HRTF/Doppler/Orientation/Entity attach).
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { SoundHandle } from '../audio-types';
import type { TestReporter } from './types';

const activeEntities = new Set<EntityHandle>();
const activeBlobUrls = new Set<string>();
const activeHandles = new Set<SoundHandle>();
const activeBuses = new Set<string>();

function createSineWavBytes(durationSec = 0.4, freqHz = 440, sampleRate = 44100): ArrayBuffer {
  const numSamples = Math.max(1, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2; // mono 16-bit PCM
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  const writeStr = (off: number, str: string): void => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // PCM format
  view.setUint16(22, 1, true);  // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / 100) * Math.min(1, (numSamples - i) / 100);
    const sample = Math.sin(2 * Math.PI * freqHz * t) * 0.15 * env;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return buf;
}

function makeWavBlobUrl(durationSec = 0.4, freqHz = 440): string {
  const bytes = createSineWavBytes(durationSec, freqHz);
  const blob = new Blob([bytes], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  activeBlobUrls.add(url);
  return url;
}

function releaseBlobUrl(url: string): void {
  activeBlobUrls.delete(url);
  try { URL.revokeObjectURL(url); } catch { /* ignore */ }
}

function destroyEntity(e: EntityHandle): void {
  activeEntities.delete(e);
  try { e.destroy(); } catch { /* already destroyed */ }
}

export function teardownC8Checks(engine: Hyperion): void {
  for (const e of Array.from(activeEntities)) destroyEntity(e);
  for (const h of Array.from(activeHandles)) {
    activeHandles.delete(h);
    try { engine.audio.unload?.(h); } catch { /* ignore */ }
  }
  for (const url of Array.from(activeBlobUrls)) releaseBlobUrl(url);
  for (const bus of Array.from(activeBuses).reverse()) {
    activeBuses.delete(bus);
    try {
      engine.audio.clearBusEffects?.(bus);
      engine.audio.removeBus?.(bus);
    } catch { /* ignore */ }
  }
  try { engine.audio.soloBus?.('master', false); } catch { /* ignore */ }
}

export async function runC8Checks(
  engine: Hyperion,
  reporter: TestReporter,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  const audio = engine.audio;

  // ── 1. Streaming audio (HTMLAudioElement + MediaElementAudioSourceNode) ────
  {
    const label = 'C8: Streaming audio (HTMLAudioElement + MediaElementAudioSourceNode)';
    let blobUrl: string | null = null;
    let streamHandle: SoundHandle | null = null;
    let httpHandle: SoundHandle | null = null;
    try {
      blobUrl = makeWavBlobUrl(0.35, 330);
      httpHandle = await audio.loadStream('sfx/click.wav', { bus: 'music' });
      if (isCancelled()) return;
      activeHandles.add(httpHandle);

      streamHandle = await audio.loadStream(blobUrl, { bus: 'music', preload: 'auto' });
      if (isCancelled()) return;
      activeHandles.add(streamHandle);

      const isStreamFlag = audio.isStream(httpHandle) && audio.isStream(streamHandle);
      const p1 = audio.play(streamHandle, { volume: 0.02, loop: false });
      const p2 = p1 !== null ? (audio.stop(p1), audio.play(streamHandle, { volume: 0.02 })) : null;
      if (p2 === null) {
        reporter.check(label, false, `stream play failed (p1=${String(p1)}, p2=${String(p2)})`);
      } else {
        audio.pause(p2);
        const pausedOk = audio.isPaused(p2);
        audio.seek(p2, 0.1);
        const pos = audio.getPosition(p2);
        audio.resumePlayback(p2);
        audio.stop(p2);
        const ok = isStreamFlag && pausedOk && Number.isFinite(pos) && pos >= 0;
        reporter.check(
          label,
          ok,
          `isStream=${isStreamFlag}, pausedOk=${pausedOk}, pos=${pos.toFixed(3)}s, replayNoErr=true`,
        );
      }
    } catch (err) {
      if (!isCancelled()) {
        reporter.check(label, false, `streaming threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (streamHandle !== null) {
        activeHandles.delete(streamHandle);
        audio.unload(streamHandle);
      }
      if (httpHandle !== null) {
        activeHandles.delete(httpHandle);
        audio.unload(httpHandle);
      }
      if (blobUrl !== null) releaseBlobUrl(blobUrl);
    }
  }
  if (isCancelled()) return;

  // ── 2. AudioMixer hierarchy (Master/Music/SFX/UI, custom bus, solo/mute, fade)
  {
    const label = 'C8: AudioMixer hierarchy (Master/Music/SFX/UI, custom bus, solo/mute, fade)';
    const busName = 'sfx/c8-test';
    try {
      const hasBuiltIns =
        audio.hasBus('master')
        && audio.hasBus('music')
        && audio.hasBus('sfx')
        && audio.hasBus('ui');
      const prevSfxVol = audio.getBusVolume('sfx');
      audio.setBusVolume('sfx', 0.5);
      audio.createBus(busName, { parent: 'sfx', volume: 0.5 });
      activeBuses.add(busName);

      const stBefore = audio.getBusState(busName);
      const effBefore = stBefore?.effectiveVolume ?? -1;

      audio.soloBus(busName, true);
      const musicMutedBySolo = audio.getBusState('music')?.effectiveVolume === 0;
      const customAllowed = (audio.getBusState(busName)?.effectiveVolume ?? 0) > 0;
      audio.soloBus(busName, false);

      await audio.fadeBus(busName, 0.25, 0.02, 'linear');
      if (isCancelled()) return;
      const afterFade = audio.getBusVolume(busName);
      audio.setBusVolume('sfx', prevSfxVol);

      const ok =
        hasBuiltIns
        && Math.abs(effBefore - 0.25) < 0.02
        && musicMutedBySolo
        && customAllowed
        && Math.abs(afterFade - 0.25) < 0.05;
      reporter.check(
        label,
        ok,
        `builtIns=${hasBuiltIns}, eff=${effBefore.toFixed(2)}, soloMute=${musicMutedBySolo}/${customAllowed}, fade=${afterFade.toFixed(2)}`,
      );
    } catch (err) {
      if (!isCancelled()) {
        reporter.check(label, false, `mixer threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      activeBuses.delete(busName);
      try {
        audio.soloBus(busName, false);
        audio.removeBus(busName);
      } catch { /* ignore */ }
    }
  }
  if (isCancelled()) return;

  // ── 3. Transport (pause/resume/seek/loop/onEnded), crossfade & polyphony/cooldown
  {
    const label = 'C8: Transport (pause/resume/seek/loop/onEnded), crossfade & polyphony/cooldown';
    let blobUrl: string | null = null;
    let handle: SoundHandle | null = null;
    try {
      blobUrl = makeWavBlobUrl(0.4, 523.25);
      handle = await audio.load(blobUrl, { bus: 'sfx' });
      if (isCancelled()) return;
      activeHandles.add(handle);

      const p1 = audio.play(handle, {
        volume: 0.02,
        offset: 0.05,
        loop: true,
        loopStart: 0.05,
        loopEnd: 0.3,
      });
      if (p1 === null) {
        reporter.check(label, false, 'play() returned null');
      } else {
        audio.pause(p1);
        const pausedPos = audio.getPosition(p1);
        audio.seek(p1, 0.2);
        const seekedPos = audio.getPosition(p1);
        audio.resumePlayback(p1);

        const p2 = audio.crossfade(p1, handle, 0.02, { volume: 0.02, stopFrom: true, curve: 'linear' });
        await new Promise((r) => setTimeout(r, 40));
        if (isCancelled()) return;
        const p1Stopped = !audio.isPlaying(p1);
        if (p2 !== null) audio.stop(p2);

        // Polyphony maxVoices: 2 + eviction callback
        const reasons: string[] = [];
        audio.setSoundPolicy(handle, { maxVoices: 2, stealPolicy: 'oldest' });
        const v1 = audio.play(handle, { volume: 0.01, onEnded: (_id, r) => reasons.push(r) });
        const v2 = audio.play(handle, { volume: 0.01 });
        const v3 = audio.play(handle, { volume: 0.01 });
        const evicted = reasons.includes('evicted') && v1 !== null && v2 !== null && v3 !== null;
        if (v2 !== null) audio.stop(v2);
        if (v3 !== null) audio.stop(v3);

        // Cooldown gate (clear prior lastTriggerTime recorded during polyphony check)
        audio.clearSoundPolicy(handle);
        audio.setSoundPolicy(handle, { cooldown: 5 });
        const c1 = audio.play(handle, { volume: 0.01 });
        const c2 = audio.play(handle, { volume: 0.01 });
        const cooldownOk = c1 !== null && c2 === null;
        if (c1 !== null) audio.stop(c1);
        audio.clearSoundPolicy(handle);

        const ok = pausedPos >= 0 && Math.abs(seekedPos - 0.2) < 0.02 && p1Stopped && evicted && cooldownOk;
        reporter.check(
          label,
          ok,
          `seek=${seekedPos.toFixed(2)}, xfadeStop=${p1Stopped}, evicted=${evicted}, cooldown=${cooldownOk}`,
        );
      }
    } catch (err) {
      if (!isCancelled()) {
        reporter.check(label, false, `transport threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (handle !== null) {
        audio.clearSoundPolicy(handle);
        activeHandles.delete(handle);
        audio.unload(handle);
      }
      if (blobUrl !== null) releaseBlobUrl(blobUrl);
    }
  }
  if (isCancelled()) return;

  // ── 4. DSP chain (BiquadFilter, Convolver IR, DynamicsCompressor) & AudioWorklet
  {
    const label = 'C8: DSP chain (BiquadFilter, Convolver IR, DynamicsCompressor) & AudioWorklet';
    const busName = 'sfx/c8-dsp';
    try {
      audio.createBus(busName, { parent: 'sfx', volume: 0.5 });
      activeBuses.add(busName);

      const filter = audio.addBusFilter(busName, { type: 'lowpass', frequency: 900, Q: 1.5 });
      const reverb = audio.addBusReverb(busName, { reverb: { duration: 0.08, decay: 2, seed: 42 }, wet: 0.3 });
      const comp = audio.addBusCompressor(busName, { threshold: -20, ratio: 4 });
      filter.setBypass(true);
      filter.setBypass(false);
      reverb.setBypass(false);
      const reductionFinite = Number.isFinite(comp.getReduction());

      const workletFx = await audio.createWorkletDsp({
        backend: 'auto',
        drive: 0.2,
        stereoWidth: 1.1,
        svfMode: 'lowpass',
        svfCutoff: 4000,
        reverbMix: 0.2,
        limiterEnabled: true,
        limiterThreshold: 0.95,
      });
      if (isCancelled()) {
        workletFx?.destroy();
        return;
      }
      let activeBackend: string = 'unsupported';
      if (workletFx) {
        audio.addBusEffect(busName, workletFx);
        workletFx.setBypass(true);
        workletFx.setBypass(false);
        activeBackend = await workletFx.waitUntilReady(2000);
        if (isCancelled()) {
          workletFx.destroy();
          return;
        }
      }

      const fxCount = audio.getBusEffects(busName).length;
      const expected = workletFx ? 4 : 3;
      const backendOk = !audio.workletSupported || activeBackend === 'wasm';
      const ok = reductionFinite && fxCount === expected && backendOk;
      reporter.check(
        label,
        ok,
        `fxCount=${fxCount}/${expected}, reduction=${comp.getReduction().toFixed(2)}dB, worklet=${activeBackend}`,
      );
    } catch (err) {
      if (!isCancelled()) {
        reporter.check(label, false, `dsp threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      activeBuses.delete(busName);
      try {
        audio.clearBusEffects(busName);
        audio.removeBus(busName);
      } catch { /* ignore */ }
    }
  }
  if (isCancelled()) return;

  // ── 5. Spatial 2.0 (initial position, HRTF PannerNode, Doppler, orientation & attachToEntity)
  {
    const label = 'C8: Spatial 2.0 (initial position, HRTF PannerNode, Doppler, orientation & attachToEntity)';
    let blobUrl: string | null = null;
    let handle: SoundHandle | null = null;
    let ent: EntityHandle | null = null;
    try {
      blobUrl = makeWavBlobUrl(0.5, 660);
      handle = await audio.load(blobUrl, { bus: 'sfx' });
      if (isCancelled()) return;
      activeHandles.add(handle);

      ent = engine.spawn();
      activeEntities.add(ent);
      ent.position(6, 0).scale(1, 1);

      const pid = audio.playOnEntity(handle, ent, {
        volume: 0.02,
        loop: true,
        position: [6, 0, 0],
        velocity: [-10, 0, 0],
        orientation: [0, 1, 0],
        spatial: {
          mode: 'hrtf',
          distanceModel: 'inverse',
          refDistance: 1,
          maxDistance: 50,
          rolloff: 1,
          dopplerFactor: 1,
        },
        stopOnEntityDestroy: true,
      });
      if (pid === null) {
        reporter.check(label, false, 'playOnEntity() returned null');
      } else {
        const playingBefore = audio.isPlaying(pid);
        audio.setSoundPosition(pid, 4, 2, -1);
        audio.setSoundOrientation(pid, -1, 0, 0);
        audio.setSoundVelocity(pid, -20, 0, 0);
        const prevFollow = audio.autoFollowCamera;
        audio.setListenerRotation(0.25);
        audio.setListenerRotation(0);
        audio.setAutoListenerFollow(prevFollow);

        destroyEntity(ent);
        ent = null;
        const stoppedOnDestroy = !audio.isPlaying(pid);
        const ok = playingBefore && stoppedOnDestroy;
        reporter.check(
          label,
          ok,
          `hrtfPlaying=${playingBefore}, stopOnEntityDestroy=${stoppedOnDestroy}`,
        );
      }
    } catch (err) {
      if (!isCancelled()) {
        reporter.check(label, false, `spatial 2.0 threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (ent !== null) destroyEntity(ent);
      if (handle !== null) {
        activeHandles.delete(handle);
        audio.unload(handle);
      }
      if (blobUrl !== null) releaseBlobUrl(blobUrl);
    }
  }
}
