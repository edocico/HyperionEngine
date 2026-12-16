//! Paged sparse external-ID -> store-slot lookup table (`1024 x 1024` two-level pages).

pub use crate::protocol_gen::MAX_EXTERNAL_ID;

const UNMAPPED: u32 = u32::MAX;
const PAGE_SHIFT: usize = 10;
const PAGE_SIZE: usize = 1 << PAGE_SHIFT; // 1024 entries per page (~8 KB)
const PAGE_MASK: usize = PAGE_SIZE - 1;

#[derive(Debug, Clone)]
struct EntityPage {
    slot: [u32; PAGE_SIZE],
    live_idx: [u32; PAGE_SIZE],
    live_count: u16,
}

impl EntityPage {
    fn new() -> Self {
        Self {
            slot: [UNMAPPED; PAGE_SIZE],
            live_idx: [UNMAPPED; PAGE_SIZE],
            live_count: 0,
        }
    }
}

/// Paged O(1) mapping from external ID (`u32`) to dense `HyperionStore` slot (`u32`).
/// Uses 1024-entry pages (~8 KB each) on demand so high sparse IDs avoid multi-MB flat vectors,
/// while maintaining a compact `live_ids` list so iteration runs in `O(live_entities)`.
#[derive(Debug, Clone)]
pub struct EntityMap {
    pages: Vec<Option<Box<EntityPage>>>,
    allocated_pages: usize,
    live_ids: Vec<u32>,
    rejected_ids: u32,
}

impl EntityMap {
    pub fn new() -> Self {
        Self {
            pages: Vec::new(),
            allocated_pages: 0,
            live_ids: Vec::new(),
            rejected_ids: 0,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.live_ids.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.live_ids.is_empty()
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
        let idx = ext_id as usize;
        let page = self.pages.get(idx >> PAGE_SHIFT)?.as_ref()?;
        let slot = page.slot[idx & PAGE_MASK];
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
        let page_idx = idx >> PAGE_SHIFT;
        let offset = idx & PAGE_MASK;
        if page_idx >= self.pages.len() {
            self.pages.resize_with(page_idx + 1, || None);
        }
        let allocated = &mut self.allocated_pages;
        let page = self.pages[page_idx].get_or_insert_with(|| {
            *allocated += 1;
            Box::new(EntityPage::new())
        });
        if page.slot[offset] == UNMAPPED {
            let live_idx = self.live_ids.len() as u32;
            self.live_ids.push(ext_id);
            page.live_idx[offset] = live_idx;
            page.live_count += 1;
        }
        page.slot[offset] = slot;
        true
    }

    /// Update the slot for an already-mapped external ID (used on swap-remove).
    #[inline]
    pub fn remap(&mut self, ext_id: u32, new_slot: u32) {
        let idx = ext_id as usize;
        if let Some(Some(page)) = self.pages.get_mut(idx >> PAGE_SHIFT) {
            let off = idx & PAGE_MASK;
            debug_assert_ne!(page.slot[off], UNMAPPED, "remap called for unmapped external ID");
            page.slot[off] = new_slot;
        }
    }

    #[inline]
    pub fn remove(&mut self, ext_id: u32) -> Option<u32> {
        let idx = ext_id as usize;
        let page = self.pages.get_mut(idx >> PAGE_SHIFT)?.as_mut()?;
        let off = idx & PAGE_MASK;
        let prev = page.slot[off];
        if prev == UNMAPPED {
            return None;
        }
        page.slot[off] = UNMAPPED;
        let live_idx = page.live_idx[off] as usize;
        page.live_idx[off] = UNMAPPED;
        page.live_count -= 1;

        self.live_ids.swap_remove(live_idx);
        if live_idx < self.live_ids.len() {
            let moved_ext = self.live_ids[live_idx] as usize;
            if let Some(Some(moved_page)) = self.pages.get_mut(moved_ext >> PAGE_SHIFT) {
                moved_page.live_idx[moved_ext & PAGE_MASK] = live_idx as u32;
            }
        }
        Some(prev)
    }

    #[inline]
    pub fn contains(&self, ext_id: u32) -> bool {
        self.get(ext_id).is_some()
    }

    #[inline]
    pub fn capacity(&self) -> usize {
        self.allocated_pages * PAGE_SIZE
    }

    pub fn shrink_to_fit(&mut self) {
        for slot in &mut self.pages {
            if let Some(page) = slot
                && page.live_count == 0
            {
                *slot = None;
                self.allocated_pages -= 1;
            }
        }
        while matches!(self.pages.last(), Some(None)) {
            self.pages.pop();
        }
        self.pages.shrink_to_fit();
        self.live_ids.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        self.pages.clear();
        self.allocated_pages = 0;
        self.live_ids.clear();
        self.rejected_ids = 0;
    }

    /// Iterate all live `(ext_id, slot)` pairs in `O(live_entities)`.
    pub fn iter_mapped(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.live_ids.iter().map(|&ext_id| {
            let idx = ext_id as usize;
            let slot = self.pages[idx >> PAGE_SHIFT]
                .as_ref()
                .expect("live_id must belong to an allocated page")
                .slot[idx & PAGE_MASK];
            (ext_id, slot)
        })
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
        assert_eq!(m.capacity(), PAGE_SIZE);

        assert_eq!(m.remove(12), Some(0));
        m.shrink_to_fit();
        assert_eq!(m.capacity(), 0);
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

    #[test]
    fn c22_paged_sparse_entity_map_memory_and_shrink() {
        let mut m = EntityMap::new();
        assert_eq!(m.capacity(), 0);
        assert!(m.insert(0, 0));
        assert!(m.insert(1_000_000, 1));
        // Paged 1024x1024 directory only allocates the 2 touched 1024-entry pages, not 1M flat slots.
        assert_eq!(m.capacity(), 2048);
        assert_eq!(m.get(0), Some(0));
        assert_eq!(m.get(1_000_000), Some(1));
        m.remap(1_000_000, 7);
        assert_eq!(m.sorted_mapped(), vec![(0, 0), (1_000_000, 7)]);

        assert_eq!(m.remove(1_000_000), Some(7));
        m.shrink_to_fit();
        assert_eq!(m.capacity(), 1024);

        assert_eq!(m.remove(0), Some(0));
        m.shrink_to_fit();
        assert_eq!(m.capacity(), 0);
    }
}
