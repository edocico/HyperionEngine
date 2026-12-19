//! Stereo algorithmic Freeverb (8 parallel LBCF combs + 4 series allpasses per channel).
//!
//! All delay buffers are allocated once in `StereoReverb::new()` — zero heap allocations
//! during `process_sample()`.

const DENORMAL_FLUSH: f32 = 1e-24;
const COMB_TUNINGS_44K: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS_TUNINGS_44K: [usize; 4] = [556, 441, 341, 225];
const STEREO_SPREAD_44K: usize = 23;
const FIXED_GAIN: f32 = 0.015;
const SCALE_ROOM: f32 = 0.28;
const OFFSET_ROOM: f32 = 0.70;
const ALLPASS_FEEDBACK: f32 = 0.5;

#[inline]
fn flush_denormal(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < DENORMAL_FLUSH {
        0.0
    } else {
        x
    }
}

#[inline]
fn scale_delay(base_44k: usize, sample_rate: f32) -> usize {
    let scaled = ((base_44k as f32) * (sample_rate / 44_100.0)).round() as usize;
    scaled.max(1)
}

#[derive(Clone, Debug)]
struct Comb {
    buf: Vec<f32>,
    idx: usize,
    filter_store: f32,
}

impl Comb {
    fn new(size: usize) -> Self {
        Self {
            buf: vec![0.0; size.max(1)],
            idx: 0,
            filter_store: 0.0,
        }
    }

    fn reset(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
        self.filter_store = 0.0;
    }

    #[inline]
    fn process(&mut self, input: f32, feedback: f32, damp1: f32, damp2: f32) -> f32 {
        let output = self.buf[self.idx];
        self.filter_store = flush_denormal(output * damp2 + self.filter_store * damp1);
        self.buf[self.idx] = flush_denormal(input + self.filter_store * feedback);
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        output
    }
}

#[derive(Clone, Debug)]
struct Allpass {
    buf: Vec<f32>,
    idx: usize,
}

impl Allpass {
    fn new(size: usize) -> Self {
        Self {
            buf: vec![0.0; size.max(1)],
            idx: 0,
        }
    }

    fn reset(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let buf_out = self.buf[self.idx];
        let output = -input + buf_out;
        self.buf[self.idx] = flush_denormal(input + buf_out * ALLPASS_FEEDBACK);
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        output
    }
}

#[derive(Clone, Debug)]
pub struct StereoReverb {
    combs_l: [Comb; 8],
    combs_r: [Comb; 8],
    allpasses_l: [Allpass; 4],
    allpasses_r: [Allpass; 4],
    mix: f32,
    room_size: f32,
    damping: f32,
    width: f32,
    feedback: f32,
    damp1: f32,
    damp2: f32,
    wet1: f32,
    wet2: f32,
}

impl StereoReverb {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate >= 8_000.0 {
            sample_rate
        } else {
            48_000.0
        };
        let spread = scale_delay(STEREO_SPREAD_44K, sr);
        let combs_l = core::array::from_fn(|i| Comb::new(scale_delay(COMB_TUNINGS_44K[i], sr)));
        let combs_r = core::array::from_fn(|i| Comb::new(scale_delay(COMB_TUNINGS_44K[i], sr) + spread));
        let allpasses_l = core::array::from_fn(|i| Allpass::new(scale_delay(ALLPASS_TUNINGS_44K[i], sr)));
        let allpasses_r = core::array::from_fn(|i| Allpass::new(scale_delay(ALLPASS_TUNINGS_44K[i], sr) + spread));

        let mut rev = Self {
            combs_l,
            combs_r,
            allpasses_l,
            allpasses_r,
            mix: 0.0,
            room_size: 0.5,
            damping: 0.4,
            width: 1.0,
            feedback: 0.0,
            damp1: 0.0,
            damp2: 0.0,
            wet1: 0.0,
            wet2: 0.0,
        };
        rev.update_coeffs();
        rev
    }

    pub fn set_params(&mut self, mix: f32, room_size: f32, damping: f32, width: f32) {
        self.mix = if mix.is_finite() { mix.clamp(0.0, 1.0) } else { 0.0 };
        self.room_size = if room_size.is_finite() { room_size.clamp(0.0, 1.0) } else { 0.5 };
        self.damping = if damping.is_finite() { damping.clamp(0.0, 1.0) } else { 0.4 };
        self.width = if width.is_finite() { width.clamp(0.0, 1.0) } else { 1.0 };
        self.update_coeffs();
    }

    pub fn reset(&mut self) {
        for c in &mut self.combs_l {
            c.reset();
        }
        for c in &mut self.combs_r {
            c.reset();
        }
        for a in &mut self.allpasses_l {
            a.reset();
        }
        for a in &mut self.allpasses_r {
            a.reset();
        }
    }

    fn update_coeffs(&mut self) {
        self.feedback = OFFSET_ROOM + self.room_size * SCALE_ROOM;
        self.damp1 = self.damping * 0.4;
        self.damp2 = 1.0 - self.damp1;
        let wet_scale = self.mix * 3.0;
        self.wet1 = wet_scale * (self.width * 0.5 + 0.5);
        self.wet2 = wet_scale * ((1.0 - self.width) * 0.5);
    }

    #[inline]
    pub fn process_sample(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        if self.mix <= 0.0 {
            return (in_l, in_r);
        }

        let input = (in_l + in_r) * FIXED_GAIN;
        let mut out_l = 0.0f32;
        let mut out_r = 0.0f32;

        for i in 0..8 {
            out_l += self.combs_l[i].process(input, self.feedback, self.damp1, self.damp2);
            out_r += self.combs_r[i].process(input, self.feedback, self.damp1, self.damp2);
        }
        for i in 0..4 {
            out_l = self.allpasses_l[i].process(out_l);
            out_r = self.allpasses_r[i].process(out_r);
        }

        let dry = 1.0 - self.mix;
        let yl = in_l * dry + out_l * self.wet1 + out_r * self.wet2;
        let yr = in_r * dry + out_r * self.wet1 + out_l * self.wet2;
        (yl, yr)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reverb_mix_zero_is_transparent() {
        let mut rev = StereoReverb::new(48_000.0);
        rev.set_params(0.0, 0.8, 0.3, 1.0);
        let (yl, yr) = rev.process_sample(0.42, -0.37);
        assert_eq!(yl, 0.42);
        assert_eq!(yr, -0.37);
    }

    #[test]
    fn reverb_generates_decorrelated_stereo_tail_and_resets_cleanly() {
        let mut rev = StereoReverb::new(48_000.0);
        rev.set_params(0.5, 0.8, 0.25, 1.0);

        let mut energy_l = 0.0f32;
        let mut energy_r = 0.0f32;
        let mut diff_lr = 0.0f32;

        for i in 0..16_000 {
            let x = if i == 0 { 1.0 } else { 0.0 };
            let (yl, yr) = rev.process_sample(x, x);
            assert!(yl.is_finite() && yr.is_finite());
            if i > 1000 {
                energy_l += yl * yl;
                energy_r += yr * yr;
                diff_lr += (yl - yr).abs();
            }
        }
        assert!(energy_l > 0.01);
        assert!(energy_r > 0.01);
        assert!(diff_lr > 0.1, "expected decorrelated stereo tail");

        rev.reset();
        let (zl, zr) = rev.process_sample(0.0, 0.0);
        assert_eq!(zl, 0.0);
        assert_eq!(zr, 0.0);
    }
}
