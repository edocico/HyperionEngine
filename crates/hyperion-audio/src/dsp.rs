//! Real-time zero-allocation stereo DSP engine matching `hyperion-dsp-processor`
//! plus stereo SVF, Freeverb algorithmic reverb, DC blocker, and lookahead limiter.

use core::f32::consts::PI;

use crate::limiter::StereoLimiter;
use crate::reverb::StereoReverb;
use crate::svf::StereoSvf;

pub const MAX_BLOCK_SIZE: usize = 512;

#[inline]
fn scrub(x: f32) -> f32 {
    if x.is_finite() { x } else { 0.0 }
}

pub struct AudioDsp {
    sample_rate: f32,
    pub in_l: [f32; MAX_BLOCK_SIZE],
    pub in_r: [f32; MAX_BLOCK_SIZE],
    pub out_l: [f32; MAX_BLOCK_SIZE],
    pub out_r: [f32; MAX_BLOCK_SIZE],

    // Core processor parameters (parity with hyperion-dsp-processor)
    drive: f32,
    bits: f32,
    downsample: usize,
    stereo_width: f32,
    dc_block: bool,
    bypass: bool,

    // Sample-and-hold state
    hold_l: f32,
    hold_r: f32,
    hold_counter: usize,

    // 1st-order DC blocker state (10 Hz high-pass)
    dc_r: f32,
    dc_prev_in_l: f32,
    dc_prev_in_r: f32,
    dc_prev_out_l: f32,
    dc_prev_out_r: f32,

    // Extended stereo modules
    svf: StereoSvf,
    reverb: StereoReverb,
    limiter: StereoLimiter,

    // Block metering
    peak_l: f32,
    peak_r: f32,
    rms_l: f32,
    rms_r: f32,
    gain_reduction_db: f32,
}

impl AudioDsp {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate >= 8_000.0 {
            sample_rate
        } else {
            48_000.0
        };
        let dc_r = (1.0 - (2.0 * PI * 10.0) / sr).clamp(0.9, 0.9999);
        Self {
            sample_rate: sr,
            in_l: [0.0; MAX_BLOCK_SIZE],
            in_r: [0.0; MAX_BLOCK_SIZE],
            out_l: [0.0; MAX_BLOCK_SIZE],
            out_r: [0.0; MAX_BLOCK_SIZE],
            drive: 0.0,
            bits: 16.0,
            downsample: 1,
            stereo_width: 1.0,
            dc_block: true,
            bypass: false,
            hold_l: 0.0,
            hold_r: 0.0,
            hold_counter: 0,
            dc_r,
            dc_prev_in_l: 0.0,
            dc_prev_in_r: 0.0,
            dc_prev_out_l: 0.0,
            dc_prev_out_r: 0.0,
            svf: StereoSvf::new(sr),
            reverb: StereoReverb::new(sr),
            limiter: StereoLimiter::new(sr),
            peak_l: 0.0,
            peak_r: 0.0,
            rms_l: 0.0,
            rms_r: 0.0,
            gain_reduction_db: 0.0,
        }
    }

    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    pub fn set_core(
        &mut self,
        drive: f32,
        bits: f32,
        downsample: f32,
        stereo_width: f32,
        dc_block: bool,
        bypass: bool,
    ) {
        self.drive = if drive.is_finite() { drive.clamp(0.0, 1.0) } else { 0.0 };
        self.bits = if bits.is_finite() { bits.clamp(1.0, 16.0) } else { 16.0 };
        let ds_raw = if downsample.is_finite() { downsample.round() } else { 1.0 };
        self.downsample = ds_raw.clamp(1.0, 32.0) as usize;
        self.stereo_width = if stereo_width.is_finite() { stereo_width.clamp(0.0, 2.0) } else { 1.0 };
        self.dc_block = dc_block;
        self.bypass = bypass;
    }

    pub fn set_svf(&mut self, mode: u32, cutoff_hz: f32, q: f32) {
        self.svf.set_params(mode, cutoff_hz, q);
    }

    pub fn set_reverb(&mut self, mix: f32, room_size: f32, damping: f32, width: f32) {
        self.reverb.set_params(mix, room_size, damping, width);
    }

    pub fn set_limiter(&mut self, enabled: bool, threshold: f32, release_ms: f32) {
        self.limiter.set_params(enabled, threshold, release_ms);
    }

    pub fn reset(&mut self) {
        self.in_l.fill(0.0);
        self.in_r.fill(0.0);
        self.out_l.fill(0.0);
        self.out_r.fill(0.0);
        self.hold_l = 0.0;
        self.hold_r = 0.0;
        self.hold_counter = 0;
        self.dc_prev_in_l = 0.0;
        self.dc_prev_in_r = 0.0;
        self.dc_prev_out_l = 0.0;
        self.dc_prev_out_r = 0.0;
        self.svf.reset();
        self.reverb.reset();
        self.limiter.reset();
        self.peak_l = 0.0;
        self.peak_r = 0.0;
        self.rms_l = 0.0;
        self.rms_r = 0.0;
        self.gain_reduction_db = 0.0;
    }

    /// Process `frames` stereo samples from `in_l/in_r` into `out_l/out_r` (zero allocations).
    pub fn process(&mut self, frames: usize) -> usize {
        let n = frames.min(MAX_BLOCK_SIZE);
        if n == 0 {
            self.peak_l = 0.0;
            self.peak_r = 0.0;
            self.rms_l = 0.0;
            self.rms_r = 0.0;
            self.gain_reduction_db = 0.0;
            return 0;
        }

        let mut peak_l = 0.0f32;
        let mut peak_r = 0.0f32;
        let mut sum_sq_l = 0.0f32;
        let mut sum_sq_r = 0.0f32;
        let mut min_gr_db = 0.0f32;

        if self.bypass {
            for i in 0..n {
                let l = scrub(self.in_l[i]);
                let r = scrub(self.in_r[i]);
                self.out_l[i] = l;
                self.out_r[i] = r;
                peak_l = peak_l.max(l.abs());
                peak_r = peak_r.max(r.abs());
                sum_sq_l += l * l;
                sum_sq_r += r * r;
            }
            self.peak_l = peak_l;
            self.peak_r = peak_r;
            self.rms_l = (sum_sq_l / n as f32).sqrt();
            self.rms_r = (sum_sq_r / n as f32).sqrt();
            self.gain_reduction_db = 0.0;
            return n;
        }

        let k = 1.0 + self.drive * 9.0;
        let drive_norm = if self.drive > 0.0 {
            let t = k.tanh();
            if t.abs() > 1e-6 { t } else { 1.0 }
        } else {
            1.0
        };
        let levels = if self.bits < 16.0 { 2.0f32.powf(self.bits) } else { 0.0 };

        for i in 0..n {
            let mut l = scrub(self.in_l[i]);
            let mut r = scrub(self.in_r[i]);

            // 1. Sample-and-hold decimation
            if self.hold_counter == 0 {
                self.hold_l = l;
                self.hold_r = r;
                self.hold_counter = self.downsample;
            }
            self.hold_counter -= 1;
            l = self.hold_l;
            r = self.hold_r;

            // 2. Soft-clip saturation
            if self.drive > 0.0 {
                l = (k * l).tanh() / drive_norm;
                r = (k * r).tanh() / drive_norm;
            }

            // 3. Bitcrusher quantization
            if levels > 0.0 {
                l = (l * levels).round() / levels;
                r = (r * levels).round() / levels;
            }

            // 4. Stereo SVF
            if self.svf.mode() != 0 {
                (l, r) = self.svf.process_sample(l, r);
            }

            // 5. Stereo Freeverb algorithmic reverb
            (l, r) = self.reverb.process_sample(l, r);

            // 6. Mid/side stereo width
            if (self.stereo_width - 1.0).abs() > 1e-6 {
                let mid = (l + r) * 0.5;
                let side = (l - r) * 0.5 * self.stereo_width;
                l = mid + side;
                r = mid - side;
            }

            // 7. DC blocker (10 Hz 1st-order high-pass)
            if self.dc_block {
                let yl = l - self.dc_prev_in_l + self.dc_r * self.dc_prev_out_l;
                let yr = r - self.dc_prev_in_r + self.dc_r * self.dc_prev_out_r;
                self.dc_prev_in_l = l;
                self.dc_prev_in_r = r;
                self.dc_prev_out_l = if yl.abs() < 1e-24 { 0.0 } else { yl };
                self.dc_prev_out_r = if yr.abs() < 1e-24 { 0.0 } else { yr };
                l = self.dc_prev_out_l;
                r = self.dc_prev_out_r;
            }

            // 8. Stereo-linked lookahead limiter
            (l, r) = self.limiter.process_sample(l, r);
            min_gr_db = min_gr_db.min(self.limiter.gain_reduction_db());

            // 9. Output NaN/Inf scrub + metering
            l = scrub(l);
            r = scrub(r);
            self.out_l[i] = l;
            self.out_r[i] = r;

            peak_l = peak_l.max(l.abs());
            peak_r = peak_r.max(r.abs());
            sum_sq_l += l * l;
            sum_sq_r += r * r;
        }

        self.peak_l = peak_l;
        self.peak_r = peak_r;
        self.rms_l = (sum_sq_l / n as f32).sqrt();
        self.rms_r = (sum_sq_r / n as f32).sqrt();
        self.gain_reduction_db = min_gr_db;
        n
    }

    pub fn peak_l(&self) -> f32 { self.peak_l }
    pub fn peak_r(&self) -> f32 { self.peak_r }
    pub fn rms_l(&self) -> f32 { self.rms_l }
    pub fn rms_r(&self) -> f32 { self.rms_r }
    pub fn gain_reduction_db(&self) -> f32 { self.gain_reduction_db }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsp_core_parity_and_nan_scrubbing() {
        let mut dsp = AudioDsp::new(48_000.0);
        dsp.set_core(0.0, 16.0, 1.0, 1.0, false, true);
        dsp.in_l[0] = 0.35;
        dsp.in_r[0] = f32::NAN;
        dsp.in_l[1] = f32::INFINITY;
        dsp.in_r[1] = -0.25;
        assert_eq!(dsp.process(2), 2);
        assert_eq!(dsp.out_l[0], 0.35);
        assert_eq!(dsp.out_r[0], 0.0);
        assert_eq!(dsp.out_l[1], 0.0);
        assert_eq!(dsp.out_r[1], -0.25);

        // Drive increases amplitude symmetrically for mid-range input.
        dsp.reset();
        dsp.set_core(0.8, 16.0, 1.0, 1.0, false, false);
        dsp.in_l[0] = 0.5;
        dsp.in_r[0] = -0.5;
        dsp.process(1);
        assert!(dsp.out_l[0] > 0.5);
        assert!((dsp.out_l[0] + dsp.out_r[0]).abs() < 1e-6);

        // stereo_width = 0 collapses to mono.
        dsp.reset();
        dsp.set_core(0.0, 16.0, 1.0, 0.0, false, false);
        dsp.in_l[0] = 0.8;
        dsp.in_r[0] = 0.2;
        dsp.process(1);
        assert!((dsp.out_l[0] - 0.5).abs() < 1e-6);
        assert!((dsp.out_r[0] - 0.5).abs() < 1e-6);

        // downsample holds samples across consecutive ticks.
        dsp.reset();
        dsp.set_core(0.0, 16.0, 4.0, 1.0, false, false);
        dsp.in_l[0] = 0.7;
        dsp.in_l[1] = -0.4;
        dsp.in_l[2] = -0.9;
        dsp.in_l[3] = 0.1;
        dsp.process(4);
        assert_eq!(dsp.out_l[1], dsp.out_l[0]);
        assert_eq!(dsp.out_l[3], dsp.out_l[0]);
    }

    #[test]
    fn dsp_dc_blocker_removes_dc_and_preserves_1khz_sine() {
        let sr = 48_000.0;
        let mut dsp = AudioDsp::new(sr);
        dsp.set_core(0.0, 16.0, 1.0, 1.0, true, false);

        // Constant DC settles near 0.
        for _ in 0..80 {
            dsp.in_l[..128].fill(0.5);
            dsp.in_r[..128].fill(0.5);
            dsp.process(128);
        }
        assert!(dsp.out_l[127].abs() < 0.01);

        // 1 kHz sine passes at > 0.99 amplitude.
        dsp.reset();
        let mut max_out = 0.0f32;
        let mut sample_idx = 0usize;
        for b in 0..16 {
            for i in 0..128 {
                let s = (2.0 * PI * 1_000.0 * sample_idx as f32 / sr).sin();
                dsp.in_l[i] = s;
                dsp.in_r[i] = s;
                sample_idx += 1;
            }
            dsp.process(128);
            if b >= 8 {
                max_out = max_out.max(dsp.peak_l());
            }
        }
        assert!(max_out > 0.99);
    }

    #[test]
    fn dsp_full_chain_svf_reverb_limiter_metering() {
        let mut dsp = AudioDsp::new(48_000.0);
        dsp.set_core(0.2, 12.0, 1.0, 1.2, true, false);
        dsp.set_svf(1, 3_000.0, 0.9);
        dsp.set_reverb(0.25, 0.65, 0.4, 1.0);
        dsp.set_limiter(true, 0.6, 60.0);

        let mut idx = 0usize;
        for _ in 0..8 {
            for i in 0..128 {
                let s = (2.0 * PI * 220.0 * idx as f32 / 48_000.0).sin();
                dsp.in_l[i] = s * 1.8;
                dsp.in_r[i] = s * 1.5;
                idx += 1;
            }
            dsp.process(128);
        }
        assert!(dsp.peak_l() <= 0.601);
        assert!(dsp.peak_r() <= 0.601);
        assert!(dsp.rms_l() > 0.0);
        assert!(dsp.gain_reduction_db() < 0.0);
    }
}
