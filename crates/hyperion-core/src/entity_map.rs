//! Dense external-ID → store-slot lookup table.

/// Upper bound on external entity IDs accepted by `EntityMap::insert()`.
/// An out-of-range ID cannot resize `ext_to_slot` into an OOM allocation;
/// it is dropped and counted in `rejected_ids()`.
/// Set to 2^20 - 1 (1,048,575 = ~4 MB max lookup table).
pub const MAX_EXTERNAL_ID: u32 = 1_048_575;

const UNMAPPED: u32 = u32::MAX;

/// Flat O(1) mapping from external ID (`u32`) to dense `HyperionStore` slot (`u32`).
#[derive(Debug, Clone)]
pub struct EntityMap {
    ext_to_slot: Vec<u32>,
    rejected_ids: u32,
}

impl EntityMap {
    pub fn new() -> Self {
        Self {
            ext_to_slot: Vec::new(),
            rejected_ids: 0,
        }
    }

    /// True if `ext_id` is within `0..=MAX_EXTERNAL_ID`.
    #[inline]
    pub fn accepts_id(&self, ext_id: u32) -> bool {
        ext_id <= MAX_EXTERNAL_ID
    }

    #[inline]
    pub fn note_rejected_id(&mut self) {
        self.rejected_ids = self.rejected_ids.saturating_add(1);
    }

    #[inline]
    pub fn rejected_ids(&self) -> u32 {
        self.rejected_ids
    }

    #[inline]
    pub fn get(&self, ext_id: u32) -> Option<u32> {
        let slot = *self.ext_to_slot.get(ext_id as usize)?;
        (slot != UNMAPPED).then_some(slot)
    }

    /// Insert `ext_id -> slot`. Returns `false` and increments `rejected_ids`
    /// if `ext_id > MAX_EXTERNAL_ID`.
    pub fn insert(&mut self, ext_id: u32, slot: u32) -> bool {
        if ext_id > MAX_EXTERNAL_ID {
            self.rejected_ids = self.rejected_ids.saturating_add(1);
            return false;
        }
        let idx = ext_id as usize;
        if idx >= self.ext_to_slot.len() {
            let max_len = MAX_EXTERNAL_ID as usize + 1;
            let new_len = (idx + 1).next_power_of_two().min(max_len);
            self.ext_to_slot.resize(new_len, UNMAPPED);
        }
        self.ext_to_slot[idx] = slot;
        true
    }

    /// Update the slot for an already-mapped external ID (used on swap-remove).
    #[inline]
    pub fn remap(&mut self, ext_id: u32, new_slot: u32) {
        if let Some(entry) = self.ext_to_slot.get_mut(ext_id as usize) {
            debug_assert_ne!(*entry, UNMAPPED, "remap called for unmapped external ID");
            *entry = new_slot;
        }
    }

    #[inline]
    pub fn remove(&mut self, ext_id: u32) -> Option<u32> {
        let entry = self.ext_to_slot.get_mut(ext_id as usize)?;
        let prev = *entry;
        if prev == UNMAPPED {
            return None;
        }
        *entry = UNMAPPED;
        Some(prev)
    }

    #[inline]
    pub fn contains(&self, ext_id: u32) -> bool {
        self.get(ext_id).is_some()
    }

    #[inline]
    pub fn capacity(&self) -> usize {
        self.ext_to_slot.len()
    }

    pub fn shrink_to_fit(&mut self) {
        while self.ext_to_slot.last() == Some(&UNMAPPED) {
            self.ext_to_slot.pop();
        }
        self.ext_to_slot.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        self.ext_to_slot.clear();
        self.rejected_ids = 0;
    }

    /// Iterate all live `(ext_id, slot)` pairs in ascending `ext_id` order.
    pub fn iter_mapped(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.ext_to_slot
            .iter()
            .enumerate()
            .filter_map(|(ext_id, &slot)| (slot != UNMAPPED).then_some((ext_id as u32, slot)))
    }
}

impl Default for EntityMap {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entity_map_insert_remap_remove_and_cap() {
        let mut m = EntityMap::new();
        assert!(m.accepts_id(0));
        assert!(m.accepts_id(MAX_EXTERNAL_ID));
        assert!(!m.accepts_id(MAX_EXTERNAL_ID + 1));

        assert!(!m.insert(MAX_EXTERNAL_ID + 1, 0));
        assert_eq!(m.rejected_ids(), 1);

        assert!(m.insert(5, 0));
        assert!(m.insert(12, 1));
        assert_eq!(m.get(5), Some(0));
        assert_eq!(m.get(12), Some(1));
        assert_eq!(m.get(7), None);

        m.remap(12, 0);
        assert_eq!(m.get(12), Some(0));
        assert_eq!(m.remove(5), Some(0));
        assert_eq!(m.remove(5), None);

        let mapped: Vec<_> = m.iter_mapped().collect();
        assert_eq!(mapped, vec![(12, 0)]);

        m.shrink_to_fit();
        assert_eq!(m.capacity(), 13);
    }
}
