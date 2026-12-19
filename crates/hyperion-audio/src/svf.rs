//! Cytomic / Andrew Simper linear trapezoidal stereo State Variable Filter (SVF).
//!
//! Modes: `0 = Off`, `1 = Lowpass`, `2 = Highpass`, `3 = Bandpass`, `4 = Notch`.

use core::f32::consts::{FRAC_1_SQRT_2, PI, SQRT_2};

const DENORMAL_FLUSH: f32 = 1e-24;

#[inline]
fn flush_denormal(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < DENORMAL_FLUSH {
        0.0
    } else {
        x
    }
}

#[derive(Clone, Debug)]
pub struct StereoSvf {
    sample_rate: f32,
    mode: u32,
    cutoff_hz: f32,
    q: f32,
    target_g: f32,
    target_k: f32,
    g: f32,
    k: f32,
    ic1_l: f32,
    ic2_l: f32,
    ic1_r: f32,
    ic2_r: f32,
}

impl StereoSvf {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate >= 8_000.0 {
            sample_rate
        } else {
            48_000.0
        };
        let mut s = Self {
            sample_rate: sr,
            mode: 0,
            cutoff_hz: 1_000.0,
            q: FRAC_1_SQRT_2,
            target_g: 0.0,
            target_k: SQRT_2,
            g: 0.0,
            k: SQRT_2,
            ic1_l: 0.0,
            ic2_l: 0.0,
            ic1_r: 0.0,
            ic2_r: 0.0,
        };
        s.update_targets();
        s.g = s.target_g;
        s.k = s.target_k;
        s
    }

    pub fn mode(&self) -> u32 {
        self.mode
    }

    pub fn set_params(&mut self, mode: u32, cutoff_hz: f32, q: f32) {
        self.mode = if mode <= 4 { mode } else { 0 };
        let max_cut = (self.sample_rate * 0.45).clamp(20.0, 20_000.0);
        let safe_cut = if cutoff_hz.is_finite() {
            cutoff_hz.clamp(20.0, max_cut)
        } else {
            1_000.0
        };
        let safe_q = if q.is_finite() {
            q.clamp(0.5, 16.0)
        } else {
            FRAC_1_SQRT_2
        };
        self.cutoff_hz = safe_cut;
        self.q = safe_q;
        self.update_targets();
    }

    pub fn reset(&mut self) {
        self.ic1_l = 0.0;
        self.ic2_l = 0.0;
        self.ic1_r = 0.0;
        self.ic2_r = 0.0;
        self.g = self.target_g;
        self.k = self.target_k;
    }

    fn update_targets(&mut self) {
        self.target_g = (PI * self.cutoff_hz / self.sample_rate).tan();
        self.target_k = 1.0 / self.q;
    }

    #[inline]
    pub fn process_sample(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        if self.mode == 0 {
            return (in_l, in_r);
        }

        // Smooth coefficients per sample to prevent zipper noise on sweeps.
        self.g += (self.target_g - self.g) * 0.05;
        self.k += (self.target_k - self.k) * 0.05;

        let a1 = 1.0 / (1.0 + self.g * (self.g + self.k));
        let a2 = self.g * a1;
        let a3 = self.g * a2;

        let out_l = Self::tick_channel(in_l, self.mode, self.k, a1, a2, a3, &mut self.ic1_l, &mut self.ic2_l);
        let out_r = Self::tick_channel(in_r, self.mode, self.k, a1, a2, a3, &mut self.ic1_r, &mut self.ic2_r);
        (out_l, out_r)
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn tick_channel(
        x: f32,
        mode: u32,
        k: f32,
        a1: f32,
        a2: f32,
        a3: f32,
        ic1: &mut f32,
        ic2: &mut f32,
    ) -> f32 {
        let v3 = x - *ic2;
        let v1 = a1 * *ic1 + a2 * v3;
        let v2 = *ic2 + a2 * *ic1 + a3 * v3;
        *ic1 = flush_denormal(2.0 * v1 - *ic1);
        *ic2 = flush_denormal(2.0 * v2 - *ic2);

        match mode {
            1 => v2,                 // Lowpass
            2 => x - k * v1 - v2,    // Highpass
            3 => v1,                 // Bandpass
            4 => x - k * v1,         // Notch
            _ => x,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms_of_sine(svf: &mut StereoSvf, freq_hz: f32, sr: f32) -> f32 {
        svf.reset();
        let total = 4096;
        let skip = 1024;
        let mut sum_sq = 0.0f32;
        for n in 0..total {
            let x = (2.0 * PI * freq_hz * n as f32 / sr).sin();
            let (yl, _) = svf.process_sample(x, x);
            if n >= skip {
                sum_sq += yl * yl;
            }
        }
        (sum_sq / (total - skip) as f32).sqrt()
    }

    #[test]
    fn svf_lowpass_highpass_bandpass_notch_responses() {
        let sr = 48_000.0;
        let mut svf = StereoSvf::new(sr);

        // Lowpass at 1 kHz passes 150 Hz and attenuates 10 kHz.
        svf.set_params(1, 1_000.0, 0.707);
        assert!(rms_of_sine(&mut svf, 150.0, sr) > 0.65);
        assert!(rms_of_sine(&mut svf, 10_000.0, sr) < 0.05);

        // Highpass at 2 kHz passes 10 kHz and attenuates 150 Hz.
        svf.set_params(2, 2_000.0, 0.707);
        assert!(rms_of_sine(&mut svf, 10_000.0, sr) > 0.65);
        assert!(rms_of_sine(&mut svf, 150.0, sr) < 0.05);

        // Bandpass at 1 kHz peaks near 1 kHz.
        svf.set_params(3, 1_000.0, 2.0);
        let bp_center = rms_of_sine(&mut svf, 1_000.0, sr);
        let bp_low = rms_of_sine(&mut svf, 100.0, sr);
        let bp_high = rms_of_sine(&mut svf, 10_000.0, sr);
        assert!(bp_center > bp_low * 3.0);
        assert!(bp_center > bp_high * 3.0);

        // Notch at 1 kHz rejects 1 kHz and passes 150 Hz / 8 kHz.
        svf.set_params(4, 1_000.0, 4.0);
        assert!(rms_of_sine(&mut svf, 1_000.0, sr) < 0.08);
        assert!(rms_of_sine(&mut svf, 150.0, sr) > 0.65);
        assert!(rms_of_sine(&mut svf, 8_000.0, sr) > 0.65);
    }

    #[test]
    fn svf_clamps_nyquist_and_stays_finite_during_sweep() {
        let mut svf = StereoSvf::new(48_000.0);
        svf.set_params(1, 99_999.0, 100.0);
        for i in 0..2048 {
            if i % 64 == 0 {
                let cut = 50.0 + (i as f32) * 8.0;
                svf.set_params(1, cut, 4.0);
            }
            let (yl, yr) = svf.process_sample(0.5, -0.5);
            assert!(yl.is_finite() && yr.is_finite());
        }
    }
}
