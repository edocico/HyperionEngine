### Task 4: `PhysicsConfig`, default y-up a `unitsPerMeter` 1, validazione, migrazione P2 e note P1

> **Deviazione esplicita dal masterplan (P1):** il default del motore passa a un mondo y-up con `unitsPerMeter = 1.0` e gravità `(0, -9.81)` al posto del `length_unit = 100.0` reso obbligatorio in `hyperion-masterplan.md` §16.6 (riga 825) e nella riga dei rischi (riga 1007); l'assert in debug è sostituito dalla validazione in ogni build. Un mondo in pixel space resta a un'opzione di distanza (`physicsConfig: { unitsPerMeter: 100 }`). Decisione reversibile agendo insieme su `PhysicsConfig::default()` e `resolvePhysicsConfig` (legati dal test testuale U2).

**Files:**
- Modify: `ts/src/types.ts` (aggiunge `PhysicsConfigOptions`, `ResolvedPhysicsConfig`, `HyperionConfig.physicsConfig`, `ResolvedConfig.physicsConfig`, `resolvePhysicsConfig`)
- Modify: `ts/src/types.test.ts` (6 test su default, scala gravità, copia difensiva, validazione `unitsPerMeter`/`gravity` e pin testuale U2 con `PhysicsConfig::default()`)
- Modify: `ts/src/hyperion.test.ts` (aggiorna `defaultConfig()` con `physicsConfig`)
- Modify: `ts/src/prefab/integration.test.ts` (aggiorna `defaultConfig()` con `physicsConfig`)
- Modify: `crates/hyperion-core/src/physics.rs` (`PhysicsConfig`, `PhysicsConfig::default()`, `PhysicsConfig::is_valid()`, `HyperionPhysicsWorld::with_config`, commento `up`, validazione in `restore_physics`, test unitari + `pixel_world()`)
- Modify: `crates/hyperion-core/src/engine.rs` (`physics_base`, `configure_physics`, `physics_base()`, `reset()`, `snapshot_restore()`, `pixel_world()`, aggiornamento `ball_falls_under_gravity` e migrazione `character_controller_grounded_on_floor`)
- Modify: `crates/hyperion-core/src/lib.rs` (`engine_physics_configure(gravity_x, gravity_y, units_per_meter) -> bool`)
- Modify: `crates/hyperion-core/src/physics_commands.rs` (aggiorna commento sulla direzione di default storica della gravità)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (helper `config`/`world_of`/`pixel_world`/`live`, `weightless_world` via `world_of`, migrazione `p11b`/`p13`/`p16`/`p17`/`p18`/`p19`, aggiunta `p40`–`p44`)
- Modify: `crates/hyperion-core/tests/verify_determinism.rs` (helper `pixel_world`, migrazione `d1`/`d2`/`d3` con premessa `lowest > 540.0` in `d3`)
- Modify: `hyperion-masterplan.md` (nota italiana in §16.6 e nella riga di rischio 1007, inclusa compatibilità di scene/tape/snapshot)
- Modify: `CLAUDE.md` (aggiorna la nota sulla gravità di default nella voce character controller, in inglese)

**Interfaces:**
- Rust `crates/hyperion-core/src/physics.rs`: `pub struct PhysicsConfig { pub units_per_meter: f32, pub gravity: Vector }` con `Default` = `(1.0, (0.0, -9.81))`, `pub fn is_valid(&self) -> bool`, e `HyperionPhysicsWorld::with_config(config: PhysicsConfig) -> Self`.
- Rust `crates/hyperion-core/src/engine.rs`: `Engine::configure_physics(&mut self, config: PhysicsConfig) -> bool` e `Engine::physics_base(&self) -> PhysicsConfig`.
- Rust WASM export `crates/hyperion-core/src/lib.rs`: `engine_physics_configure(gravity_x: f32, gravity_y: f32, units_per_meter: f32) -> bool`.
- TypeScript `ts/src/types.ts`: `PhysicsConfigOptions`, `ResolvedPhysicsConfig`, `HyperionConfig.physicsConfig?: PhysicsConfigOptions`, `ResolvedConfig.physicsConfig: ResolvedPhysicsConfig`, validati da `validateConfig`.

---

- [ ] **Step 1: Scrivere i test RED in TypeScript (`types.test.ts`, `hyperion.test.ts`, `integration.test.ts`)**

Aggiungere in fondo a `ts/src/types.test.ts` la suite `describe('physicsConfig (step 8b, decision 4 (iii-b), U2)', ...)`:

```ts
describe('physicsConfig (step 8b, decision 4 (iii-b), U2)', () => {
  const canvas = {} as HTMLCanvasElement;
  const resolve = (physicsConfig?: HyperionConfig['physicsConfig']) =>
    validateConfig({ canvas, physicsConfig }).physicsConfig;

  it('resolves the y-up unit world by default', () => {
    expect(resolve()).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
    expect(resolve({})).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
  });

  it('scales the default gravity with unitsPerMeter', () => {
    expect(resolve({ unitsPerMeter: 100 })).toEqual({ unitsPerMeter: 100, gravity: { x: 0, y: -981 } });
    expect(resolve({ unitsPerMeter: 2 }).gravity).toEqual({ x: 0, y: -9.81 * 2 });
  });

  it('keeps a gravity given explicitly, as a copy', () => {
    const gravity = { x: 1, y: 2 };
    const resolved = resolve({ unitsPerMeter: 100, gravity });
    expect(resolved).toEqual({ unitsPerMeter: 100, gravity: { x: 1, y: 2 } });
    expect(resolved.gravity).not.toBe(gravity);
    expect(resolve({ gravity: { x: 0, y: 0 } })).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: 0 } });
  });

  it('throws on a unitsPerMeter that is not a finite number above 0', () => {
    for (const unitsPerMeter of [Number.NaN, Infinity, -Infinity, 0, -1]) {
      expect(() => resolve({ unitsPerMeter }), String(unitsPerMeter))
        .toThrow(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${unitsPerMeter}`);
    }
  });

  it('throws on a gravity that is not finite', () => {
    for (const gravity of [{ x: Number.NaN, y: 0 }, { x: 0, y: Infinity }, { x: 0, y: -Infinity }]) {
      expect(() => resolve({ gravity }), `(${gravity.x}, ${gravity.y})`)
        .toThrow(`physicsConfig.gravity must have a finite x and y, got (${gravity.x}, ${gravity.y})`);
    }
  });

  it('matches PhysicsConfig::default() in physics.rs', () => {
    const rust = readFileSync(new URL('../../crates/hyperion-core/src/physics.rs', import.meta.url), 'utf8');
    const m = /impl Default for PhysicsConfig \{[\s\S]*?Self \{ units_per_meter: (-?[0-9.]+), gravity: Vector::new\((-?[0-9.]+), (-?[0-9.]+)\) \}/
      .exec(rust);
    expect(m, 'the literal of PhysicsConfig::default()').not.toBeNull();
    const [unitsPerMeter, gx, gy] = [Number(m![1]), Number(m![2]), Number(m![3])];
    expect(resolve()).toEqual({ unitsPerMeter, gravity: { x: gx, y: gy } });
    // The default gravity scales with unitsPerMeter from the same per-unit value.
    expect(resolve({ unitsPerMeter: 100 }).gravity)
      .toEqual({ x: (gx / unitsPerMeter) * 100, y: (gy / unitsPerMeter) * 100 });
  });
});
```

Aggiornare `defaultConfig()` in `ts/src/hyperion.test.ts` (dopo `streamingBudgetBytesPerFrame`) e `ts/src/prefab/integration.test.ts` (dopo `streamingBudgetBytesPerFrame`):

```ts
    physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
```

Verificare il RED prima di toccare `ts/src/types.ts`:

```sh
npx --prefix ts vitest run --root ts src/types.test.ts
./ts/node_modules/.bin/tsc --noEmit -p ts
```

Atteso: tutti e 6 i nuovi test di `types.test.ts` falliscono (`validateConfig(...).physicsConfig` è `undefined` e `PhysicsConfig::default()` non esiste ancora in `physics.rs`), e `tsc` segnala che `physicsConfig` non esiste su `HyperionConfig` / `ResolvedConfig`.

---

- [ ] **Step 2: Implementare `PhysicsConfigOptions`, `ResolvedConfig.physicsConfig` e `resolvePhysicsConfig` in `ts/src/types.ts`**

In `ts/src/types.ts`:

```ts
  /** Max bytes fetched per frame for texture streaming. Default: 256KB. */
  streamingBudgetBytesPerFrame?: number;
  /**
   * The physics world's scale and gravity. Default: y-up at one world unit
   * per meter, gravity (0, -9.81). `validateConfig` fills the defaults and
   * validates it, in every build.
   */
  physicsConfig?: PhysicsConfigOptions;
}

/** The physics world's scale and gravity, both optional (`physicsConfig`). */
export interface PhysicsConfigOptions {
  /**
   * World units per meter: Rapier's `length_unit`, which scales its
   * tolerances and its sleep threshold. Default 1, the unit world of the
   * default camera (20 units tall); a pixel world passes 100. A finite number
   * above 0.
   */
  unitsPerMeter?: number;
  /**
   * Gravity in world units per second squared. Default (0, -9.81 ×
   * unitsPerMeter): y-up, standard gravity at the world's scale. Finite.
   */
  gravity?: { x: number; y: number };
}

/** `physicsConfig` with its defaults filled in. */
export interface ResolvedPhysicsConfig {
  unitsPerMeter: number;
  gravity: { x: number; y: number };
}

/** Resolved config with all defaults applied. */
export interface ResolvedConfig {
  maxEntities: number;
  commandBufferSize: number;
  mode: ExecutionMode;
  preferredMode?: 'auto' | 'A' | 'B' | 'C';
  fixedDt: number;
  maxSubsteps: number;
  renderScale: number;
  scatterThreshold: number;
  textureStreaming: boolean;
  streamingBudgetBytesPerFrame: number;
  physicsConfig: ResolvedPhysicsConfig;
}
```

E in `validateConfig`:

```ts
  return {
    // ... campi esistenti ...
    streamingBudgetBytesPerFrame: config.streamingBudgetBytesPerFrame ?? 256 * 1024,
    physicsConfig: resolvePhysicsConfig(config.physicsConfig),
  };
}

/**
 * `physicsConfig` with its defaults: one world unit per meter and a gravity
 * of (0, -9.81 × unitsPerMeter), the defaults of `PhysicsConfig::default()` in
 * `physics.rs` (`types.test.ts` reads them there). Throws on a unitsPerMeter
 * that is not a finite number above 0 and on a non-finite gravity, the rule
 * of `PhysicsConfig::is_valid`. The gravity is copied.
 */
function resolvePhysicsConfig(options: PhysicsConfigOptions = {}): ResolvedPhysicsConfig {
  const unitsPerMeter = options.unitsPerMeter ?? 1;
  if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0) {
    throw new Error(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${String(unitsPerMeter)}`);
  }
  const gravity = options.gravity ?? { x: 0, y: -9.81 * unitsPerMeter };
  if (!Number.isFinite(gravity.x) || !Number.isFinite(gravity.y)) {
    throw new Error(`physicsConfig.gravity must have a finite x and y, got (${String(gravity.x)}, ${String(gravity.y)})`);
  }
  return { unitsPerMeter, gravity: { x: gravity.x, y: gravity.y } };
}
```

Verificare `tsc --noEmit -p ts`: passa; dei 6 test in `types.test.ts` restano rossi solo il test finale `matches PhysicsConfig::default() in physics.rs` finché `physics.rs` non viene aggiornato nello Step 5.

---

- [ ] **Step 3: Aggiungere le note P1 nella documentazione (`hyperion-masterplan.md` e `CLAUDE.md`)**

1. In `hyperion-masterplan.md` §16.6 (subito dopo la riga 825), aggiungere in italiano:

```markdown
> **Nota (deviazione esplicita — passo 8b):** Il default del motore è `unitsPerMeter = 1.0` (`length_unit = 1.0`) con gravità `(0, -9.81)` (asse Y verso l'alto), calibrato per il mondo in unità della camera di default (alta 20 unità). Per un mondo in pixel space si passa esplicitamente `physicsConfig: { unitsPerMeter: 100 }` (che imposta `length_unit = 100` e gravità `(0, -981)`). L'assert in debug è sostituito dalla validazione in ogni build: una gravità non finita o un `unitsPerMeter` non finito o `<= 0` vengono rifiutati in Rust (`configure_physics`, `SetGravity`, snapshot restore) e lanciano in TypeScript (`validateConfig`). **Compatibilità:** le scene e i command tape che dipendono dal mondo fisico di default si comportano diversamente dal passo 8b in poi (i corpi cadono verso il basso e su scala unitaria); gli snapshot salvano e ripristinano la propria gravità e il proprio `length_unit`. Riferimento: `docs/plans/2026-09-27-open-items-round-plan.md` §2, passo 8b.
```

2. In `hyperion-masterplan.md` riga 1007 (tabella dei rischi), aggiornare la cella della mitigazione mantenendo la nota storica e aggiungendo in italiano:

```markdown
| `length_unit` non configurato per pixel space | Alta (se dimenticato) | Alto | Override a 100.0 nel costruttore (Rapier default è 1.0), assert in debug, documenta prominentemente *(Deviazione passo 8b: il default del motore è `unitsPerMeter = 1.0` con gravità `(0, -9.81)` per il mondo unitario della camera di default, con validazione in ogni build al posto dell'assert in debug; un mondo in pixel space passa `physicsConfig: { unitsPerMeter: 100 }`; v. `docs/plans/2026-09-27-open-items-round-plan.md` §2, passo 8b.)* |
```

3. In `CLAUDE.md` (voce `Character controller up follows gravity`, in inglese per regola di `AGENTS.md`):

```markdown
- **Character controller `up` follows gravity** — derived as `-normalize(gravity)`, falling back to +Y for zero gravity. Override per entity with `SetCharacterUp` (52). The engine's default physics world is y-up (`unitsPerMeter = 1.0`, gravity `(0, -9.81)` — an explicit deviation from masterplan §16.6); pass `physicsConfig: { unitsPerMeter: 100 }` for a pixel world (`length_unit = 100`, gravity `(0, -981)`). Scenes and command tapes relying on the default physics world behave differently from step 8b on (bodies fall down at unit scale), while snapshots carry and restore their own gravity and `length_unit`.
```

---

- [ ] **Step 4: Scrivere i test RED in Rust (`physics.rs` e `verify_physics.rs` `p40`–`p44`)**

1. In `crates/hyperion-core/src/physics.rs` (`mod tests`), aggiungere:

```rust
    /// Step 8b (decision 4 (iii-b), P1): the default world is y-up at one
    /// world unit per meter, under standard gravity.
    #[test]
    fn physics_config_default_is_a_y_up_unit_world() {
        let cfg = PhysicsConfig::default();
        assert_eq!(cfg.units_per_meter, 1.0, "one world unit per meter");
        assert_eq!((cfg.gravity.x, cfg.gravity.y), (0.0, -9.81), "y-up: gravity pulls toward -y");
        assert!(cfg.is_valid());
    }

    /// A world is valid with a finite gravity (zero included) and a
    /// units_per_meter that is a finite number above 0.
    #[test]
    fn physics_config_validity() {
        use rapier2d::prelude::Vector;
        let ok = PhysicsConfig { units_per_meter: 100.0, gravity: Vector::new(0.0, 980.0) };
        assert!(ok.is_valid());
        assert!(PhysicsConfig { gravity: Vector::new(0.0, 0.0), ..ok }.is_valid(), "zero gravity is a world");
        for (name, bad) in [
            ("NaN gravity x", PhysicsConfig { gravity: Vector::new(f32::NAN, 0.0), ..ok }),
            ("infinite gravity y", PhysicsConfig { gravity: Vector::new(0.0, f32::INFINITY), ..ok }),
            ("NaN units_per_meter", PhysicsConfig { units_per_meter: f32::NAN, ..ok }),
            ("infinite units_per_meter", PhysicsConfig { units_per_meter: f32::INFINITY, ..ok }),
            ("units_per_meter 0", PhysicsConfig { units_per_meter: 0.0, ..ok }),
            ("units_per_meter -0", PhysicsConfig { units_per_meter: -0.0, ..ok }),
            ("units_per_meter -1", PhysicsConfig { units_per_meter: -1.0, ..ok }),
        ] {
            assert!(!bad.is_valid(), "{name} is not a world");
        }
    }

    /// with_config builds the world it is given; new() is with_config of the default.
    #[test]
    fn physics_world_with_config() {
        use rapier2d::prelude::Vector;
        let pw = HyperionPhysicsWorld::with_config(PhysicsConfig {
            units_per_meter: 100.0,
            gravity: Vector::new(3.0, 980.0),
        });
        assert_eq!((pw.gravity.x, pw.gravity.y, pw.integration_parameters.length_unit), (3.0, 980.0, 100.0));
        let (new, default) = (HyperionPhysicsWorld::new(), HyperionPhysicsWorld::with_config(PhysicsConfig::default()));
        assert_eq!(
            (new.gravity, new.integration_parameters.length_unit),
            (default.gravity, default.integration_parameters.length_unit),
            "new() is with_config(PhysicsConfig::default())"
        );
    }
```

2. In `crates/hyperion-core/tests/verify_physics.rs`, importare `PhysicsConfig` da `hyperion_core::physics` e aggiungere gli helper + `p40`–`p44`:

```rust
fn config(gx: f32, gy: f32, units_per_meter: f32) -> PhysicsConfig {
    PhysicsConfig { units_per_meter, gravity: rapier2d::math::Vector::new(gx, gy) }
}
/// A world named by its gravity and scale (rule P2), set through
/// `configure_physics`: it is also the engine's base.
fn world_of(gx: f32, gy: f32, units_per_meter: f32) -> Engine {
    let mut e = Engine::new();
    assert!(e.configure_physics(config(gx, gy, units_per_meter)), "premise: a valid world");
    e
}
/// The world the older tests above were written for, the engine's default
/// until step 8b: gravity (0, +980), down in a y-down pixel space, at
/// length_unit 100.
fn pixel_world() -> Engine {
    world_of(0.0, 980.0, 100.0)
}
/// The live world's gravity and length unit.
fn live(e: &Engine) -> (f32, f32, f32) {
    (e.physics.gravity.x, e.physics.gravity.y, e.physics.integration_parameters.length_unit)
}

#[test]
fn p40_configure_physics_refuses_an_invalid_world_and_changes_nothing() {
    let e = Engine::new();
    assert_eq!(e.physics_base(), PhysicsConfig::default(), "the engine starts on the default base");
    assert_eq!(live(&e), (0.0, -9.81, 1.0), "the default world is y-up at one unit per meter");
    let invalid = [
        ("NaN gravity x", config(f32::NAN, -9.81, 1.0)),
        ("infinite gravity y", config(0.0, f32::INFINITY, 1.0)),
        ("NaN units_per_meter", config(0.0, -9.81, f32::NAN)),
        ("infinite units_per_meter", config(0.0, -9.81, f32::INFINITY)),
        ("units_per_meter 0", config(0.0, -9.81, 0.0)),
        ("units_per_meter -1", config(0.0, -9.81, -1.0)),
    ];
    for (start, mut e) in [("the default world", Engine::new()), ("a configured world", world_of(1.0, -20.0, 2.0))] {
        let (base, world) = (e.physics_base(), live(&e));
        for (name, cfg) in invalid {
            assert!(!e.configure_physics(cfg), "{start}: {name} is refused");
            assert_eq!(e.physics_base(), base, "{start}: {name} leaves the base");
            assert_eq!(live(&e), world, "{start}: {name} leaves the live world");
        }
    }
}

#[test]
fn p41_configure_physics_applies_a_valid_world_and_keeps_it_as_the_base() {
    let mut e = Engine::new();
    for cfg in [config(1.0, -20.0, 2.0), config(0.0, 0.0, 100.0)] {
        assert!(e.configure_physics(cfg), "{cfg:?} is a world");
        assert_eq!(e.physics_base(), cfg, "{cfg:?} is the base");
        assert_eq!(live(&e), (cfg.gravity.x, cfg.gravity.y, cfg.units_per_meter), "{cfg:?} is the live world");
    }
}

#[cfg(feature = "dev-tools")]
#[test]
fn p42_reset_rebuilds_the_configured_world() {
    let mut e = world_of(1.0, -20.0, 2.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.body_count(), 1, "premise: a body to clear");
    e.reset();
    assert_eq!(e.physics.body_count(), 0, "reset clears the bodies");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "reset rebuilds the configured world");
    assert_eq!(e.physics_base(), config(1.0, -20.0, 2.0), "and keeps the base");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p43_a_restore_takes_the_snapshots_world_over_the_base() {
    let mut src = world_of(1.0, -20.0, 2.0);
    src.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot));
    assert_eq!(e.physics.body_count(), 1, "premise: the snapshot's body is back");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "the snapshot's world wins over the base");
    assert_eq!(e.physics_base(), config(0.0, -5.0, 3.0), "the base stays the restoring engine's");
    e.reset();
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "a reset after the restore returns to the base");

    // HSNP v3 without a physics section: the header, an empty entity map, physics_present 0.
    let mut bare = Vec::new();
    bare.extend_from_slice(b"HSNP");
    bare.extend_from_slice(&hyperion_core::engine::SNAPSHOT_VERSION.to_le_bytes());
    bare.extend_from_slice(&0u64.to_le_bytes()); // tick
    bare.extend_from_slice(&0u32.to_le_bytes()); // entity_count
    bare.extend_from_slice(&0u32.to_le_bytes()); // map_len
    bare.push(0); // physics_present
    let mut e = world_of(0.0, -5.0, 3.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert!(e.snapshot_restore(&bare), "premise: a snapshot without physics restores");
    assert_eq!(e.physics.body_count(), 0, "the restored world is empty");
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "and it is the base");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p44_a_snapshot_with_an_invalid_world_fails_to_restore() {
    let snapshot = world_of(0.0, -20.0, 2.0).snapshot_create();
    // The physics section opens with the world: gravity x, gravity y, length unit.
    let world: Vec<u8> = [0.0f32, -20.0, 2.0].iter().flat_map(|v| v.to_le_bytes()).collect();
    let at: Vec<usize> = (0..=snapshot.len() - 12).filter(|&i| snapshot[i..i + 12] == world[..]).collect();
    assert_eq!(at.len(), 1, "premise: the snapshot holds its world once");
    for (name, bad) in [
        ("NaN gravity x", [f32::NAN, -20.0, 2.0]),
        ("infinite gravity y", [0.0, f32::INFINITY, 2.0]),
        ("NaN length unit", [0.0, -20.0, f32::NAN]),
        ("infinite length unit", [0.0, -20.0, f32::INFINITY]),
        ("length unit 0", [0.0, -20.0, 0.0]),
        ("length unit -2", [0.0, -20.0, -2.0]),
    ] {
        let mut data = snapshot.clone();
        for (k, v) in bad.iter().enumerate() {
            data[at[0] + 4 * k..at[0] + 4 * k + 4].copy_from_slice(&v.to_le_bytes());
        }
        let mut e = world_of(0.0, -5.0, 3.0);
        e.process_commands(&[spawn2d(7)]);
        assert!(!e.snapshot_restore(&data), "{name}: the restore fails");
        assert_eq!(live(&e), (0.0, -5.0, 3.0), "{name}: the world is untouched");
        assert!(e.entity_map.get(7).is_some(), "{name}: the entities are untouched");
    }
    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot), "premise: the snapshot as written restores");
    assert_eq!(live(&e), (0.0, -20.0, 2.0), "premise: with its world");
}
```

Eseguire il RED con `cargo test -p hyperion-core --all-features --no-fail-fast`:

```
error[E0422]: cannot find struct, variant or union type `PhysicsConfig` in module `crate::physics`
...
error[E0599]: no method named `configure_physics` found for struct `engine::Engine` in the current scope
...
error[E0599]: no associated function or constant named `with_config` found for struct `world::HyperionPhysicsWorld` in the current scope
...
error[E0599]: no method named `physics_base` found for struct `Engine` in the current scope
error: could not compile `hyperion-core` (test "verify_physics") due to 10 previous errors
```

---

- [ ] **Step 5: Implementare `PhysicsConfig`, `with_config`, `Engine::configure_physics` / `physics_base`, `engine_physics_configure` e validazione in `restore_physics`**

1. In `crates/hyperion-core/src/physics.rs` (`mod world`), definire `PhysicsConfig`, `Default`, `is_valid()` e aggiornare `HyperionPhysicsWorld::new` / `with_config`:

```rust
    /// The physics world's scale and gravity (step 8b, decision 4 (iii)).
    ///
    /// `Engine::configure_physics` validates one, applies it and keeps it as
    /// the engine's base: `reset` rebuilds the world from the base, and so
    /// does `snapshot_restore`, before the snapshot's own gravity and length
    /// unit replace it.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct PhysicsConfig {
        /// World units per meter: Rapier's `length_unit`. Rapier scales its
        /// tolerances with it (a prediction distance of 0.002 × it) and its
        /// sleep threshold (0.4 × it units/s, held for 2 s).
        pub units_per_meter: f32,
        /// Gravity, in world units per second squared.
        pub gravity: Vector,
    }

    impl Default for PhysicsConfig {
        /// y-up at one world unit per meter, under standard gravity: the unit
        /// world of the default camera, 20 units tall. A pixel world passes
        /// `units_per_meter` 100 and gravity (0, -981). `validateConfig`
        /// (`ts/src/types.ts`) resolves the same defaults, and `types.test.ts`
        /// reads this literal to pin them.
        fn default() -> Self {
            Self { units_per_meter: 1.0, gravity: Vector::new(0.0, -9.81) }
        }
    }

    impl PhysicsConfig {
        /// A finite gravity, and a `units_per_meter` that is a finite number
        /// above 0: what `Engine::configure_physics` accepts, and what the
        /// snapshot restore accepts from a snapshot.
        pub fn is_valid(&self) -> bool {
            self.gravity.is_finite() && self.units_per_meter.is_finite() && self.units_per_meter > 0.0
        }
    }
```

In `HyperionPhysicsWorld`:

```rust
        /// Create a physics world with the default config
        /// (`PhysicsConfig::default()`): y-up, one world unit per meter,
        /// gravity (0, -9.81).
        pub fn new() -> Self {
            Self::with_config(PhysicsConfig::default())
        }

        /// Create a physics world with `config`'s gravity and length unit.
        /// `config` must be valid (`PhysicsConfig::is_valid`): the engine
        /// builds worlds only from its validated base.
        pub fn with_config(config: PhysicsConfig) -> Self {
            let (collision_send, collision_recv) = std::sync::mpsc::channel();
            let (force_send, force_recv) = std::sync::mpsc::channel();

            Self {
                gravity: config.gravity,
                integration_parameters: IntegrationParameters {
                    length_unit: config.units_per_meter,
                    ..Default::default()
                },
                physics_pipeline: PhysicsPipeline::new(),
                // ... invariato ...
```

In `crates/hyperion-core/src/physics.rs` (`snapshot::restore_physics`):

```rust
        // ── World config ──
        let gx = read!(f32);
        let gy = read!(f32);
        let length_unit = read!(f32);
        let config = PhysicsConfig { units_per_meter: length_unit, gravity: Vector::new(gx, gy) };
        if !config.is_valid() {
            return false;
        }
        physics.gravity = config.gravity;
        physics.integration_parameters.length_unit = config.units_per_meter;
```

Aggiornare i commenti sulla gravità storica `(0, +980)` in `physics.rs` (`default_character_up`) e `physics_commands.rs`.

2. In `crates/hyperion-core/src/engine.rs`:

- Campo `physics_base: crate::physics::PhysicsConfig` inizializzato in `Engine::new()` a `crate::physics::PhysicsConfig::default()`;
- Metodi pubblici sotto `#[cfg(feature = "physics-2d")]`:

```rust
// ── Physics world config (step 8b) ───────────────────────────────
#[cfg(feature = "physics-2d")]
impl Engine {
    /// Validate `config`, apply it to the live world and keep it as the
    /// engine's base, which `reset` and `snapshot_restore` rebuild from.
    /// Returns `false`, and changes nothing, on a config that is not valid
    /// (`PhysicsConfig::is_valid`: a non-finite gravity, a `units_per_meter`
    /// that is not a finite number above 0). Bodies keep their state: only
    /// the gravity and Rapier's length unit change.
    pub fn configure_physics(&mut self, config: crate::physics::PhysicsConfig) -> bool {
        if !config.is_valid() {
            return false;
        }
        self.physics_base = config;
        self.physics.gravity = config.gravity;
        self.physics.integration_parameters.length_unit = config.units_per_meter;
        true
    }

    /// The physics world's base: the last config `configure_physics`
    /// accepted, `PhysicsConfig::default()` before any.
    pub fn physics_base(&self) -> crate::physics::PhysicsConfig {
        self.physics_base
    }
}
```

- In `Engine::reset()` e `Engine::snapshot_restore()`: usare `crate::physics::HyperionPhysicsWorld::with_config(self.physics_base)` al posto di `HyperionPhysicsWorld::new()`.

3. In `crates/hyperion-core/src/lib.rs`:

```rust
/// Configure the physics world's gravity and scale (`Engine::configure_physics`):
/// validated, applied, and kept as the base that a reset or a snapshot restore
/// rebuilds from. Returns false, and changes nothing, on a non-finite gravity,
/// on a `units_per_meter` that is not a finite number above 0, and before
/// `engine_init()`.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_configure(gravity_x: f32, gravity_y: f32, units_per_meter: f32) -> bool {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            engine.configure_physics(physics::PhysicsConfig {
                units_per_meter,
                gravity: rapier2d::math::Vector::new(gravity_x, gravity_y),
            })
        } else {
            false
        }
    }
}
```

---

- [ ] **Step 6: Misura e migrazione P2 + audit di regime**

Eseguire il flip del default e misurare tutti i test che falliscono:

```sh
cargo test -p hyperion-core --all-features --no-fail-fast
```

Misura al solo flip (`t4-flip-alone-all.txt`): **13 failure**:
- 7 in `--lib`: `engine::tests::ball_falls_under_gravity`, `engine::tests::character_controller_grounded_on_floor`, `physics::tests::physics_sync_post_writes_back_transform2d`, `physics::tests::physics_world_default_gravity`, `physics::tests::physics_world_default_length_unit`, `physics::tests::physics_world_default_trait`, `physics::tests::physics_world_step_moves_dynamic_body`;
- 1 in `verify_determinism`: `d2_ccd_prevents_tunneling_and_the_control_still_tunnels`;
- 5 in `verify_physics`: `p11b_teleport_body_clears_velocity`, `p13_character_up_follows_gravity`, `p16_child_of_a_physics_body_follows_it_on_the_gpu`, `p17_a_parented_physics_body_is_drawn_on_its_collider`, `p18_rotation_angle_rotates_a_3d_body_and_keeps_its_momentum`.

Applicare la regola P2 e l'audit di regime:
1. **Riscrivere i test del default** (`physics.rs` + `engine.rs`):
   - `physics_world_default_gravity` -> `(0.0, -9.81)`;
   - `physics_world_default_length_unit` -> `1.0`;
   - `physics_world_default_trait` -> `(0.0, -9.81)`;
   - `physics_world_step_moves_dynamic_body` -> `(-0.2..-0.1).contains(&body.translation().y)`;
   - `engine::tests::ball_falls_under_gravity` -> `(-0.2..-0.1).contains(&t.y)`.
2. **Spostare in `pixel_world()` i test scritti per il regime pixel `(0, +980), 100.0`:**
   - `physics.rs`: `fn pixel_world() -> HyperionPhysicsWorld` usato in `physics_sync_post_writes_back_transform2d`;
   - `engine.rs`: `fn pixel_world() -> Engine` usato in `character_controller_grounded_on_floor`;
   - `verify_physics.rs`: `p11b`, `p13` (con commento esplicito), `p16`, `p17`, `p18`, e `weightless_world()` tramite `world_of(0.0, 0.0, 100.0)`;
   - `verify_determinism.rs`: `fn pixel_world() -> Engine` usato in `d2`.
3. **Audit di regime sui test che passavano anche col nuovo default:**
   - `verify_determinism.rs`: `d1_identical_runs_produce_identical_state` e `d3_deep_contacts_resolve_at_large_coordinates` spostati in `pixel_world()` perché nel mondo y-up la pila cade via dalla piattaforma (`origin_x` / contatti profondi non più esercitati); in `d3` aggiunta la premessa `assert!(lowest > 540.0, ...)`;
   - `verify_physics.rs`: `p19_a_position_after_a_teleport_wins_and_keeps_the_zeroed_velocity` spostato in `pixel_world()` con premessa rafforzata `assert!(body_state(&e, 0).3 > 20.0, ...)` (col vecchio bound `> 1.0` il valore assoluto o una configurazione sbagliata potevano falsare la premessa).

---

- [ ] **Step 7: Verifica GREEN completa e mutazione M1–M7**

Compilare entrambe le WASM (con Node 24 su `PATH` o via `fnm exec --using=24`):

```sh
npm --prefix ts run build:wasm
npm --prefix ts run build:wasm:physics
```

Eseguire tutta la matrice Rust, clippy, `wasm32` check, `tsc` e `vitest --no-cache`:

```sh
cargo test -p hyperion-core --lib                                   # 223 passed
cargo test -p hyperion-core --lib --features physics-2d             # 304 passed
cargo test -p hyperion-core --lib --features dev-tools              # 254 passed
cargo test -p hyperion-core --lib --all-features                    # 350 passed
cargo test -p hyperion-core --tests --no-fail-fast                  # 223+9+0+19+8+0+1+8+0 = 268 passed
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 304+9+0+19+8+58+10+8+0 = 416 passed
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 254+9+0+19+8+0+1+8+5 = 304 passed
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 350+9+4+19+8+62+10+8+5 = 475 passed
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache                    # 116 file, 2257 passed | 7 skipped
```

Eseguire la mutazione controllata M1–M7 (`evidence/t4-mutants.sh` -> `7/7 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `PhysicsConfig::default()` con gravità `(0.0, 9.81)` | `cargo test -p hyperion-core --features physics-2d` | `ball_falls_under_gravity`, `physics_config_default_is_a_y_up_unit_world`, `physics_world_default_gravity`, `physics_world_default_trait`, `physics_world_step_moves_dynamic_body` (+ pin U2 in `types.test.ts`) |
| **M2** | `PhysicsConfig::is_valid()` con `units_per_meter >= 0.0` | `cargo test -p hyperion-core --features physics-2d` | `physics_config_validity` |
| **M3** | `Engine::reset()` con `HyperionPhysicsWorld::new()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p42_reset_rebuilds_the_configured_world`, `p43_a_restore_takes_the_snapshots_world_over_the_base` |
| **M4** | `restore_physics()` con `if false` al posto di `if !config.is_valid()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p44_a_snapshot_with_an_invalid_world_fails_to_restore` |
| **M5** | `Engine::snapshot_restore()` con `HyperionPhysicsWorld::new()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p43_a_restore_takes_the_snapshots_world_over_the_base` |
| **M6** | `resolvePhysicsConfig()` in `ts/src/types.ts` con `{ x: 0, y: 9.81 * unitsPerMeter }` | `npx --prefix ts vitest run --root ts --no-cache src/types.test.ts` | 3 test in `types.test.ts` (`resolves the y-up unit world by default`, `scales the default gravity with unitsPerMeter`, `matches PhysicsConfig::default() in physics.rs`) |
| **M7** | `resolvePhysicsConfig()` in `ts/src/types.ts` con `unitsPerMeter < 0` | `npx --prefix ts vitest run --root ts --no-cache src/types.test.ts` | `throws on a unitsPerMeter that is not a finite number above 0` |

Verificare `git status --short` pulito dopo la mutazione (ripristino via `trap`).

---

- [ ] **Step 8: Commit atomico dei 12 file**

```sh
git add \
  CLAUDE.md \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/lib.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/src/physics_commands.rs \
  crates/hyperion-core/tests/verify_determinism.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  hyperion-masterplan.md \
  ts/src/hyperion.test.ts \
  ts/src/prefab/integration.test.ts \
  ts/src/types.test.ts \
  ts/src/types.ts
git commit -m "feat(8b): PhysicsConfig, default y-up a unitsPerMeter 1, validazione, test in mondo esplicito e note P1"
```
