//! Compact u64-backed bitsets and per-slot dirty tracking for `HyperionStore`.

/// Dynamically-sized bitset tracking per-slot flags (`u64` words).
#[derive(Debug, Clone)]
pub struct BitSet {
    bits: Vec<u64>,
    count: usize,
}

impl BitSet {
    pub fn new() -> Self {
        Self {
            bits: Vec::new(),
            count: 0,
        }
    }

    pub fn set(&mut self, index: usize) {
        let word = index >> 6;
        let bit = index & 63;
        if word >= self.bits.len() {
            self.bits.resize(word + 1, 0);
        }
        let mask = 1u64 << bit;
        if self.bits[word] & mask == 0 {
            self.bits[word] |= mask;
            self.count += 1;
        }
    }

    pub fn clear_bit(&mut self, index: usize) {
        let word = index >> 6;
        if word >= self.bits.len() {
            return;
        }
        let mask = 1u64 << (index & 63);
        if self.bits[word] & mask != 0 {
            self.bits[word] &= !mask;
            self.count -= 1;
        }
    }

    pub fn get(&self, index: usize) -> bool {
        let word = index >> 6;
        if word >= self.bits.len() {
            return false;
        }
        (self.bits[word] >> (index & 63)) & 1 != 0
    }

    pub fn clear(&mut self) {
        self.bits.fill(0);
        self.count = 0;
    }

    pub fn count(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn words(&self) -> &[u64] {
        &self.bits
    }

    pub fn ensure_capacity(&mut self, num_bits: usize) {
        let words = num_bits.div_ceil(64);
        if self.bits.len() < words {
            self.bits.resize(words, 0);
        }
    }

    pub fn shrink_to_fit(&mut self, active_bits: usize) {
        let needed_words = active_bits.div_ceil(64);
        self.bits.truncate(needed_words);
        let rem = active_bits & 63;
        if rem != 0
            && let Some(last) = self.bits.last_mut()
        {
            *last &= (1u64 << rem) - 1;
        }
        self.count = self.bits.iter().map(|w| w.count_ones() as usize).sum();
        self.bits.shrink_to_fit();
    }

    /// Iterate over all set bit indices `< limit` in ascending order using `trailing_zeros()`.
    pub fn iter_ones(&self, limit: usize) -> BitSetOnesIter<'_> {
        let max_words = if limit == 0 {
            0
        } else {
            limit.div_ceil(64).min(self.bits.len())
        };
        let mut iter = BitSetOnesIter {
            words: &self.bits[..max_words],
            limit,
            word_idx: 0,
            cur_word: 0,
        };
        if max_words > 0 {
            iter.cur_word = self.bits[0];
        }
        iter
    }
}

impl Default for BitSet {
    fn default() -> Self {
        Self::new()
    }
}

/// Word-accelerated iterator over set bit indices `< limit`.
pub struct BitSetOnesIter<'a> {
    words: &'a [u64],
    limit: usize,
    word_idx: usize,
    cur_word: u64,
}

impl Iterator for BitSetOnesIter<'_> {
    type Item = usize;

    #[inline]
    fn next(&mut self) -> Option<usize> {
        loop {
            if self.cur_word != 0 {
                let tz = self.cur_word.trailing_zeros() as usize;
                self.cur_word &= self.cur_word - 1;
                let idx = (self.word_idx << 6) + tz;
                if idx < self.limit {
                    return Some(idx);
                }
                self.word_idx = self.words.len();
                self.cur_word = 0;
                return None;
            }
            self.word_idx += 1;
            if self.word_idx >= self.words.len() {
                return None;
            }
            self.cur_word = self.words[self.word_idx];
        }
    }
}

/// Word-accelerated iterator over the union `(a | b)` of two bitsets `< limit`.
pub struct DirtyPairIter<'a> {
    a: &'a [u64],
    b: &'a [u64],
    limit: usize,
    max_words: usize,
    word_idx: usize,
    cur_word: u64,
}

impl<'a> DirtyPairIter<'a> {
    #[inline]
    fn load_word(&self, word_idx: usize) -> u64 {
        let aw = self.a.get(word_idx).copied().unwrap_or(0);
        let bw = self.b.get(word_idx).copied().unwrap_or(0);
        aw | bw
    }
}

impl Iterator for DirtyPairIter<'_> {
    type Item = usize;

    #[inline]
    fn next(&mut self) -> Option<usize> {
        loop {
            if self.cur_word != 0 {
                let tz = self.cur_word.trailing_zeros() as usize;
                self.cur_word &= self.cur_word - 1;
                let idx = (self.word_idx << 6) + tz;
                if idx < self.limit {
                    return Some(idx);
                }
                self.word_idx = self.max_words;
                self.cur_word = 0;
                return None;
            }
            self.word_idx += 1;
            if self.word_idx >= self.max_words {
                return None;
            }
            self.cur_word = self.load_word(self.word_idx);
        }
    }
}

/// Word-accelerated iterator over the union `(t | b | m)` of three bitsets `< limit`.
pub struct DirtyUnionIter<'a> {
    t: &'a [u64],
    b: &'a [u64],
    m: &'a [u64],
    limit: usize,
    max_words: usize,
    word_idx: usize,
    cur_word: u64,
}

impl<'a> DirtyUnionIter<'a> {
    #[inline]
    fn load_word(&self, word_idx: usize) -> u64 {
        let tw = self.t.get(word_idx).copied().unwrap_or(0);
        let bw = self.b.get(word_idx).copied().unwrap_or(0);
        let mw = self.m.get(word_idx).copied().unwrap_or(0);
        tw | bw | mw
    }
}

impl Iterator for DirtyUnionIter<'_> {
    type Item = usize;

    #[inline]
    fn next(&mut self) -> Option<usize> {
        loop {
            if self.cur_word != 0 {
                let tz = self.cur_word.trailing_zeros() as usize;
                self.cur_word &= self.cur_word - 1;
                let idx = (self.word_idx << 6) + tz;
                if idx < self.limit {
                    return Some(idx);
                }
                self.word_idx = self.max_words;
                self.cur_word = 0;
                return None;
            }
            self.word_idx += 1;
            if self.word_idx >= self.max_words {
                return None;
            }
            self.cur_word = self.load_word(self.word_idx);
        }
    }
}

/// Tracks per-slot dirty state across three domains: transform, bounds, render meta.
#[derive(Debug, Clone)]
pub struct DirtyTracker {
    pub transform_dirty: BitSet,
    pub bounds_dirty: BitSet,
    pub meta_dirty: BitSet,
}

impl DirtyTracker {
    pub fn new() -> Self {
        Self {
            transform_dirty: BitSet::new(),
            bounds_dirty: BitSet::new(),
            meta_dirty: BitSet::new(),
        }
    }

    pub fn mark_transform_dirty(&mut self, slot: usize) {
        self.transform_dirty.set(slot);
    }

    pub fn mark_bounds_dirty(&mut self, slot: usize) {
        self.bounds_dirty.set(slot);
    }

    pub fn mark_meta_dirty(&mut self, slot: usize) {
        self.meta_dirty.set(slot);
    }

    pub fn mark_all_dirty(&mut self, slot: usize) {
        self.transform_dirty.set(slot);
        self.bounds_dirty.set(slot);
        self.meta_dirty.set(slot);
    }

    pub fn clear_slot(&mut self, slot: usize) {
        self.transform_dirty.clear_bit(slot);
        self.bounds_dirty.clear_bit(slot);
        self.meta_dirty.clear_bit(slot);
    }

    pub fn is_transform_dirty(&self, slot: usize) -> bool {
        self.transform_dirty.get(slot)
    }

    pub fn is_bounds_dirty(&self, slot: usize) -> bool {
        self.bounds_dirty.get(slot)
    }

    pub fn is_meta_dirty(&self, slot: usize) -> bool {
        self.meta_dirty.get(slot)
    }

    pub fn is_any_dirty(&self, slot: usize) -> bool {
        self.transform_dirty.get(slot)
            || self.bounds_dirty.get(slot)
            || self.meta_dirty.get(slot)
    }

    pub fn any_dirty(&self) -> bool {
        !self.transform_dirty.is_empty()
            || !self.bounds_dirty.is_empty()
            || !self.meta_dirty.is_empty()
    }

    #[inline]
    pub fn has_transform_or_bounds_dirty(&self) -> bool {
        !self.transform_dirty.is_empty() || !self.bounds_dirty.is_empty()
    }

    pub fn transform_dirty_count(&self) -> usize {
        self.transform_dirty.count()
    }

    pub fn bounds_dirty_count(&self) -> usize {
        self.bounds_dirty.count()
    }

    pub fn meta_dirty_count(&self) -> usize {
        self.meta_dirty.count()
    }

    pub fn iter_transform_dirty(&self, limit: usize) -> BitSetOnesIter<'_> {
        self.transform_dirty.iter_ones(limit)
    }

    pub fn iter_transform_or_bounds_dirty(&self, limit: usize) -> DirtyPairIter<'_> {
        let a = self.transform_dirty.words();
        let b = self.bounds_dirty.words();
        let words_len = a.len().max(b.len());
        let max_words = if limit == 0 {
            0
        } else {
            limit.div_ceil(64).min(words_len)
        };
        let mut iter = DirtyPairIter {
            a,
            b,
            limit,
            max_words,
            word_idx: 0,
            cur_word: 0,
        };
        if max_words > 0 {
            iter.cur_word = iter.load_word(0);
        }
        iter
    }

    pub fn iter_any_dirty(&self, limit: usize) -> DirtyUnionIter<'_> {
        let t = self.transform_dirty.words();
        let b = self.bounds_dirty.words();
        let m = self.meta_dirty.words();
        let words_len = t.len().max(b.len()).max(m.len());
        let max_words = if limit == 0 {
            0
        } else {
            limit.div_ceil(64).min(words_len)
        };
        let mut iter = DirtyUnionIter {
            t,
            b,
            m,
            limit,
            max_words,
            word_idx: 0,
            cur_word: 0,
        };
        if max_words > 0 {
            iter.cur_word = iter.load_word(0);
        }
        iter
    }

    pub fn clear(&mut self) {
        self.transform_dirty.clear();
        self.bounds_dirty.clear();
        self.meta_dirty.clear();
    }

    pub fn ensure_capacity(&mut self, capacity: usize) {
        self.transform_dirty.ensure_capacity(capacity);
        self.bounds_dirty.ensure_capacity(capacity);
        self.meta_dirty.ensure_capacity(capacity);
    }

    pub fn shrink_to_fit(&mut self, active_slots: usize) {
        self.transform_dirty.shrink_to_fit(active_slots);
        self.bounds_dirty.shrink_to_fit(active_slots);
        self.meta_dirty.shrink_to_fit(active_slots);
    }
}

impl Default for DirtyTracker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitset_basic_and_word_boundaries() {
        let mut bs = BitSet::new();
        assert_eq!(bs.count(), 0);
        assert!(bs.is_empty());

        for idx in [0, 63, 64, 65, 127, 128] {
            bs.set(idx);
            bs.set(idx); // idempotent
        }
        assert_eq!(bs.count(), 6);
        assert_eq!(bs.iter_ones(200).collect::<Vec<_>>(), vec![0, 63, 64, 65, 127, 128]);
        assert_eq!(bs.iter_ones(65).collect::<Vec<_>>(), vec![0, 63, 64]);

        bs.clear_bit(64);
        bs.clear_bit(64); // idempotent
        bs.clear_bit(999); // out of bounds safe
        assert_eq!(bs.count(), 5);
        assert!(!bs.get(64));
        assert_eq!(bs.iter_ones(200).collect::<Vec<_>>(), vec![0, 63, 65, 127, 128]);

        bs.shrink_to_fit(66);
        assert_eq!(bs.count(), 3);
        assert_eq!(bs.iter_ones(200).collect::<Vec<_>>(), vec![0, 63, 65]);
    }

    #[test]
    fn dirty_tracker_union_iterator_and_clear_slot() {
        let mut dt = DirtyTracker::new();
        dt.mark_transform_dirty(1);
        dt.mark_bounds_dirty(64);
        dt.mark_meta_dirty(129);
        dt.mark_bounds_dirty(1); // overlap with transform
        dt.mark_all_dirty(200); // beyond limit 130

        assert!(dt.any_dirty());
        assert_eq!(
            dt.iter_any_dirty(130).collect::<Vec<_>>(),
            vec![1, 64, 129]
        );

        dt.clear_slot(1);
        assert!(!dt.is_any_dirty(1));
        assert_eq!(dt.iter_any_dirty(130).collect::<Vec<_>>(), vec![64, 129]);

        dt.clear();
        assert!(!dt.any_dirty());
        assert_eq!(dt.iter_any_dirty(300).count(), 0);
    }

    #[test]
    fn c15_dirty_pair_iter_excludes_meta_only_slots() {
        let mut dt = DirtyTracker::new();
        dt.mark_meta_dirty(2);
        dt.mark_meta_dirty(130);
        assert!(!dt.has_transform_or_bounds_dirty());
        assert_eq!(dt.iter_transform_or_bounds_dirty(200).collect::<Vec<_>>(), Vec::<usize>::new());

        dt.mark_transform_dirty(1);
        dt.mark_bounds_dirty(64);
        dt.mark_transform_dirty(64);
        dt.mark_bounds_dirty(205);
        assert!(dt.has_transform_or_bounds_dirty());
        assert_eq!(dt.iter_transform_or_bounds_dirty(200).collect::<Vec<_>>(), vec![1, 64]);
        assert_eq!(dt.iter_transform_or_bounds_dirty(210).collect::<Vec<_>>(), vec![1, 64, 205]);
    }
}
