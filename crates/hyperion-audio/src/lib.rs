//! Zero-dependency, zero-import pure `extern "C"` real-time DSP kernel for Hyperion's
//! `AudioWorkletProcessor`.

use core::ptr::addr_of_mut;

pub mod dsp;
pub mod limiter;
pub mod reverb;
pub mod svf;

use dsp::{AudioDsp, MAX_BLOCK_SIZE};

const MAX_SLOTS: usize = 64;

struct Slot {
    generation: u16,
    dsp: Option<Box<AudioDsp>>,
}

impl Slot {
    const fn empty() -> Self {
        Self {
            generation: 1,
            dsp: None,
        }
    }
}

static mut SLOTS: [Slot; MAX_SLOTS] = [const { Slot::empty() }; MAX_SLOTS];

#[inline]
fn pack_handle(idx: usize, generation: u16) -> u32 {
    ((generation as u32) << 16) | (idx as u32)
}

#[inline]
fn unpack_handle(handle: u32) -> Option<(usize, u16)> {
    let generation = (handle >> 16) as u16;
    let idx = (handle & 0xFFFF) as usize;
    if generation == 0 || idx >= MAX_SLOTS {
        None
    } else {
        Some((idx, generation))
    }
}

fn with_dsp<R>(handle: u32, default: R, f: impl FnOnce(&mut AudioDsp) -> R) -> R {
    let Some((idx, generation)) = unpack_handle(handle) else {
        return default;
    };
    // SAFETY: AudioWorklet WASM execution is single-threaded per module instance.
    unsafe {
        let slots = &mut *addr_of_mut!(SLOTS);
        let slot = &mut slots[idx];
        if slot.generation != generation {
            return default;
        }
        match slot.dsp.as_mut() {
            Some(d) => f(d),
            None => default,
        }
    }
}

/// Create a new DSP processor instance and return its generational handle (`0` on exhaustion).
#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_create(sample_rate: f32) -> u32 {
    // SAFETY: single-threaded AudioWorklet WASM instance.
    unsafe {
        let slots = &mut *addr_of_mut!(SLOTS);
        for (idx, slot) in slots.iter_mut().enumerate() {
            if slot.dsp.is_none() {
                slot.dsp = Some(Box::new(AudioDsp::new(sample_rate)));
                return pack_handle(idx, slot.generation);
            }
        }
        0
    }
}

/// Destroy a DSP instance and bump its slot generation. Returns `1` on success, `0` if invalid.
#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_destroy(handle: u32) -> u32 {
    let Some((idx, generation)) = unpack_handle(handle) else {
        return 0;
    };
    // SAFETY: single-threaded AudioWorklet WASM instance.
    unsafe {
        let slots = &mut *addr_of_mut!(SLOTS);
        let slot = &mut slots[idx];
        if slot.generation != generation || slot.dsp.is_none() {
            return 0;
        }
        slot.dsp = None;
        slot.generation = slot.generation.wrapping_add(1).max(1);
        1
    }
}

/// Clear all internal delay lines, filter states, and meters.
#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_reset(handle: u32) {
    with_dsp(handle, (), |d| d.reset());
}

/// Maximum number of frames accepted per `audio_dsp_process()` call.
#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_max_block_size() -> u32 {
    MAX_BLOCK_SIZE as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_input_left_ptr(handle: u32) -> *mut f32 {
    with_dsp(handle, core::ptr::null_mut(), |d| d.in_l.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_input_right_ptr(handle: u32) -> *mut f32 {
    with_dsp(handle, core::ptr::null_mut(), |d| d.in_r.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_output_left_ptr(handle: u32) -> *mut f32 {
    with_dsp(handle, core::ptr::null_mut(), |d| d.out_l.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_output_right_ptr(handle: u32) -> *mut f32 {
    with_dsp(handle, core::ptr::null_mut(), |d| d.out_r.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_set_core(
    handle: u32,
    drive: f32,
    bits: f32,
    downsample: f32,
    stereo_width: f32,
    dc_block: u32,
    bypass: u32,
) {
    with_dsp(handle, (), |d| {
        d.set_core(drive, bits, downsample, stereo_width, dc_block != 0, bypass != 0);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_set_svf(handle: u32, mode: u32, cutoff_hz: f32, q: f32) {
    with_dsp(handle, (), |d| d.set_svf(mode, cutoff_hz, q));
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_set_reverb(
    handle: u32,
    mix: f32,
    room_size: f32,
    damping: f32,
    width: f32,
) {
    with_dsp(handle, (), |d| d.set_reverb(mix, room_size, damping, width));
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_set_limiter(
    handle: u32,
    enabled: u32,
    threshold: f32,
    release_ms: f32,
) {
    with_dsp(handle, (), |d| d.set_limiter(enabled != 0, threshold, release_ms));
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_process(handle: u32, frames: u32) -> u32 {
    with_dsp(handle, 0, |d| d.process(frames as usize) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_meter_peak_l(handle: u32) -> f32 {
    with_dsp(handle, 0.0, |d| d.peak_l())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_meter_peak_r(handle: u32) -> f32 {
    with_dsp(handle, 0.0, |d| d.peak_r())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_meter_rms_l(handle: u32) -> f32 {
    with_dsp(handle, 0.0, |d| d.rms_l())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_meter_rms_r(handle: u32) -> f32 {
    with_dsp(handle, 0.0, |d| d.rms_r())
}

#[unsafe(no_mangle)]
pub extern "C" fn audio_dsp_meter_gain_reduction_db(handle: u32) -> f32 {
    with_dsp(handle, 0.0, |d| d.gain_reduction_db())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generational_handles_isolate_instances_and_reject_stale_handles() {
        let h1 = audio_dsp_create(48_000.0);
        let h2 = audio_dsp_create(48_000.0);
        assert_ne!(h1, 0);
        assert_ne!(h2, 0);
        assert_ne!(h1, h2);
        assert_eq!(audio_dsp_max_block_size(), MAX_BLOCK_SIZE as u32);

        audio_dsp_set_core(h1, 0.0, 16.0, 1.0, 1.0, 0, 1);
        audio_dsp_set_core(h2, 0.5, 16.0, 1.0, 1.0, 0, 0);

        // SAFETY: pointers come from live instances and block size is 128 <= MAX_BLOCK_SIZE.
        unsafe {
            *audio_dsp_input_left_ptr(h1) = 0.5;
            *audio_dsp_input_left_ptr(h2) = 0.5;
            assert_eq!(audio_dsp_process(h1, 128), 128);
            assert_eq!(audio_dsp_process(h2, 128), 128);
            assert_eq!(*audio_dsp_output_left_ptr(h1), 0.5);
            assert!(*audio_dsp_output_left_ptr(h2) > 0.5);
        }

        assert_eq!(audio_dsp_destroy(h1), 1);
        assert_eq!(audio_dsp_destroy(h1), 0);
        assert_eq!(audio_dsp_process(h1, 128), 0);
        assert!(audio_dsp_input_left_ptr(h1).is_null());

        let h3 = audio_dsp_create(48_000.0);
        assert_ne!(h3, 0);
        assert_ne!(h3, h1); // generation bumped
        assert_eq!(audio_dsp_destroy(h2), 1);
        assert_eq!(audio_dsp_destroy(h3), 1);
    }
}
