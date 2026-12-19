//! Stereo-linked lookahead peak limiter with safety soft-clip.
//!
//! Lookahead delay buffers are allocated once in `StereoLimiter::new()` — zero heap
//! allocations during `process_sample()`.

const MAX_LOOKAHEAD_SAMPLES: usize = 256;

#[derive(Clone, Debug)]
pub struct StereoLimiter {
    sample_rate: f32,
    enabled: bool,
    threshold: f32,
    release_ms: f32,
    attack_coeff: f32,
    release_coeff: f32,
    envelope: f32,
    last_gain_reduction_db: f32,
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    idx: usize,
}

impl StereoLimiter {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate >= 8_000.0 {
            sample_rate
        } else {
            48_000.0
        };
        let lookahead = ((sr * 0.002).round() as usize).clamp(1, MAX_LOOKAHEAD_SAMPLES);
        let mut lim = Self {
            sample_rate: sr,
            enabled: false,
            threshold: 0.95,
            release_ms: 80.0,
            attack_coeff: 0.0,
            release_coeff: 0.0,
            envelope: 0.0,
            last_gain_reduction_db: 0.0,
            buf_l: vec![0.0; lookahead],
            buf_r: vec![0.0; lookahead],
            idx: 0,
        };
        lim.update_coeffs();
        lim
    }

    pub fn set_params(&mut self, enabled: bool, threshold: f32, release_ms: f32) {
        self.enabled = enabled;
        self.threshold = if threshold.is_finite() {
            threshold.clamp(0.1, 1.0)
        } else {
            0.95
        };
        self.release_ms = if release_ms.is_finite() {
            release_ms.clamp(5.0, 500.0)
        } else {
            80.0
        };
        self.update_coeffs();
    }

    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.idx = 0;
        self.envelope = 0.0;
        self.last_gain_reduction_db = 0.0;
    }

    pub fn gain_reduction_db(&self) -> f32 {
        self.last_gain_reduction_db
    }

    fn update_coeffs(&mut self) {
        let attack_sec = 0.0005f32;
        let release_sec = self.release_ms * 0.001;
        self.attack_coeff = (-1.0 / (self.sample_rate * attack_sec)).exp();
        self.release_coeff = (-1.0 / (self.sample_rate * release_sec)).exp();
    }

    #[inline]
    pub fn process_sample(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        if !self.enabled {
            self.last_gain_reduction_db = 0.0;
            return (in_l, in_r);
        }

        let peak = in_l.abs().max(in_r.abs());
        if peak > self.envelope {
            self.envelope = peak + self.attack_coeff * (self.envelope - peak);
        } else {
            self.envelope = peak + self.release_coeff * (self.envelope - peak);
        }

        let gain = if self.envelope > self.threshold {
            self.threshold / self.envelope
        } else {
            1.0
        };

        let gr_db = if gain < 1.0 {
            20.0 * gain.max(1e-6).log10()
        } else {
            0.0
        };
        self.last_gain_reduction_db = gr_db;

        let delayed_l = self.buf_l[self.idx];
        let delayed_r = self.buf_r[self.idx];
        self.buf_l[self.idx] = in_l;
        self.buf_r[self.idx] = in_r;
        self.idx += 1;
        if self.idx >= self.buf_l.len() {
            self.idx = 0;
        }

        let ceiling = self.threshold.max(0.1);
        let yl = Self::soft_clip(delayed_l * gain, ceiling);
        let yr = Self::soft_clip(delayed_r * gain, ceiling);
        (yl, yr)
    }

    #[inline]
    fn soft_clip(x: f32, ceiling: f32) -> f32 {
        if x.abs() <= ceiling {
            x
        } else {
            ceiling * (x / ceiling).tanh()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_attenuates_hot_peaks_and_leaves_quiet_signals_intact() {
        let mut lim = StereoLimiter::new(48_000.0);
        lim.set_params(true, 0.8, 50.0);

        // Quiet signal passes untouched after lookahead delay.
        let mut max_quiet_gr = 0.0f32;
        let mut last_q = (0.0, 0.0);
        for _ in 0..512 {
            last_q = lim.process_sample(0.2, -0.2);
            max_quiet_gr = max_quiet_gr.min(lim.gain_reduction_db());
        }
        assert!((last_q.0 - 0.2).abs() < 1e-5);
        assert_eq!(max_quiet_gr, 0.0);

        // Hot signal gets clamped below threshold and reports negative gain reduction.
        let mut max_out = 0.0f32;
        let mut min_gr = 0.0f32;
        for _ in 0..1024 {
            let (yl, yr) = lim.process_sample(2.0, -2.0);
            max_out = max_out.max(yl.abs().max(yr.abs()));
            min_gr = min_gr.min(lim.gain_reduction_db());
        }
        assert!(max_out <= 0.8001, "expected output <= threshold, got {max_out}");
        assert!(min_gr < -3.0, "expected negative gain reduction, got {min_gr}");
    }
}
