//! Dense external-ID → store-slot lookup table.

pub use crate::protocol_gen::MAX_EXTERNAL_ID;

const UNMAPPED: u32 = u32::MAX;

/// Flat O(1) mapping from external ID (`u32`) to dense `HyperionStore` slot (`u32`).
/// Maintains a compact `live_ids` list so iteration runs in `O(live_entities)`.
#[derive(Debug, Clone)]
pub struct EntityMap {
    ext_to_slot: Vec<u32>,
    ext_to_live_idx: Vec<u32>,
    live_ids: Vec<u32>,
    rejected_ids: u32,
}

impl EntityMap {
    pub fn new() -> Self {
        Self {
            ext_to_slot: Vec::new(),
            ext_to_live_idx: Vec::new(),
            live_ids: Vec::new(),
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
            self.ext_to_live_idx.resize(new_len, UNMAPPED);
        }
        if self.ext_to_slot[idx] == UNMAPPED {
            let live_idx = self.live_ids.len() as u32;
            self.live_ids.push(ext_id);
            self.ext_to_live_idx[idx] = live_idx;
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
        let idx = ext_id as usize;
        let entry = self.ext_to_slot.get_mut(idx)?;
        let prev = *entry;
        if prev == UNMAPPED {
            return None;
        }
        *entry = UNMAPPED;
        let live_idx = self.ext_to_live_idx[idx] as usize;
        self.ext_to_live_idx[idx] = UNMAPPED;
        self.live_ids.swap_remove(live_idx);
        if live_idx < self.live_ids.len() {
            let moved_ext = self.live_ids[live_idx] as usize;
            self.ext_to_live_idx[moved_ext] = live_idx as u32;
        }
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
            self.ext_to_live_idx.pop();
        }
        self.ext_to_slot.shrink_to_fit();
        self.ext_to_live_idx.shrink_to_fit();
        self.live_ids.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        self.ext_to_slot.clear();
        self.ext_to_live_idx.clear();
        self.live_ids.clear();
        self.rejected_ids = 0;
    }

    /// Iterate all live `(ext_id, slot)` pairs in `O(live_entities)`.
    pub fn iter_mapped(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.live_ids
            .iter()
            .map(|&ext_id| (ext_id, self.ext_to_slot[ext_id as usize]))
    }

    /// Return all live `(ext_id, slot)` pairs sorted strictly by ascending `ext_id`.
    pub fn sorted_mapped(&self) -> Vec<(u32, u32)> {
        let mut entries: Vec<(u32, u32)> = self.iter_mapped().collect();
        entries.sort_unstable_by_key(|&(ext_id, _)| ext_id);
        entries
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

    #[test]
    fn c15_dense_live_iteration_and_sorted_mapped() {
        let mut m = EntityMap::new();
        assert!(m.insert(40, 0));
        assert!(m.insert(2, 1));
        assert!(m.insert(999_999, 2));
        assert!(m.insert(17, 3));
        assert_eq!(m.remove(999_999), Some(2));
        m.remap(17, 2);

        let unordered: Vec<_> = m.iter_mapped().collect();
        assert_eq!(unordered.len(), 3);
        assert_eq!(m.sorted_mapped(), vec![(2, 1), (17, 2), (40, 0)]);

        assert_eq!(m.remove(2), Some(1));
        m.remap(40, 1);
        assert_eq!(m.sorted_mapped(), vec![(17, 2), (40, 1)]);
    }
}
