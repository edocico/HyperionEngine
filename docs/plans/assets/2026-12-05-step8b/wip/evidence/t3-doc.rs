    /// Contact force event translated to external entity IDs.
    ///
    /// Rapier reports a pair when its summed contact force is ABOVE the
    /// threshold of its colliders with `CONTACT_FORCE_EVENTS`, and Hyperion
    /// leaves that threshold at Rapier's 0: a pair in contact that pushes (a
    /// ball pressed on a wall) reports once per fixed step, every step kept,
    /// so an update of N ticks gives N events, for as long as its dynamic
    /// bodies are awake. A pair touching without pushing reports nothing, and
    /// so does a sleeping one (2 s below 0.4 × length_unit units/s; a
    /// persistent force does not keep a body awake). Callers filter by
    /// magnitude.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
