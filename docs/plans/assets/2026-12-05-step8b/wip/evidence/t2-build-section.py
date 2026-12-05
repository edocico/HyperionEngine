import subprocess, pathlib
P = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b'
M = P + '/mirror'
def show(rev, path, a, b):
    s = subprocess.run(['git', 'show', f'{rev}:{path}'], cwd=M, capture_output=True, text=True, check=True).stdout
    lines = s.split('\n')
    return '\n'.join(lines[a-1:b])
H, B = 'HEAD', 'f223efb'
VP = 'crates/hyperion-core/tests/verify_physics.rs'
RS = 'crates/hyperion-core/src/physics.rs'
TS = 'ts/src/physics-api.ts'
TT = 'ts/src/physics-api.test.ts'
F = '```'
def code(lang, body):
    return f'{F}{lang}\n{body}\n{F}'

# sanity checks on the anchors used below
assert show(B, VP, 1181, 1181) == '}'
assert show(H, VP, 1183, 1183).startswith('// ───')
assert show(H, VP, 1270, 1270) == '}'
assert show(B, RS, 187, 187).strip() == '/// Collision event translated to external entity IDs.'
assert show(B, RS, 196, 196).strip().startswith('}  // 12 bytes total')
assert show(H, RS, 204, 204).strip().startswith('}  // 12 bytes total')
assert show(B, RS, 511, 511).strip() == '_pad: [0; 2],'
assert show(B, RS, 1921, 1921).strip() == '_pad: [0; 2],'
assert show(B, TS, 33, 33) == 'export interface CollisionEvent {'
assert show(B, TS, 38, 38) == '}'
assert show(H, TS, 46, 46) == '}'
assert show(B, TS, 55, 55).startswith('type CollisionCallback')
assert show(H, TS, 63, 63).startswith('/** `removed`')
assert show(H, TS, 67, 67).startswith('type SensorCallback')
assert show(B, TS, 81, 81) == 'export function drainCollisionEvents('
assert show(H, TS, 91, 91) == '/**' and show(H, TS, 97, 97) == ' */'
assert show(B, TS, 93, 93).strip() == 'isSensor: dv.getUint8(off + 9) !== 0,'
assert show(B, TS, 202, 202).strip().startswith('onCollisionEnd(cb')
assert show(H, TS, 220, 226).endswith('{') and show(H, TS, 226, 226).strip().startswith('onCollisionEnd(cb')
assert show(B, TS, 226, 226).strip().startswith('onSensorExit(sensorEntityId')
assert show(H, TS, 256, 256).strip().startswith('onSensorExit(sensorEntityId')
assert show(B, TS, 261, 261).strip() == 'for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor);'
assert show(B, TT, 33, 33) == '});'
assert show(B, TT, 119, 119).startswith("  it('onContactForce fires callback with direction'")
assert show(H, TT, 34, 34).startswith("  it('reads byte 10 as removed")
assert show(H, TT, 58, 58) == '  });'
assert show(H, TT, 145, 145).startswith("  it('passes removed last")
assert show(H, TT, 183, 183) == '  });'

rust_tests = show(H, VP, 1183, 1270)
struct_old = show(B, RS, 187, 196)
struct_new = show(H, RS, 187, 204)
tr_old = show(B, RS, 509, 511)
tr_new = show(H, RS, 517, 520)
lit_old = show(B, RS, 1919, 1922)
lit_new = show(H, RS, 1928, 1932)
iface_old = show(B, TS, 33, 38)
iface_new = show(H, TS, 33, 46)
types_old = show(B, TS, 55, 57)
types_new = show(H, TS, 63, 67)
drain_doc = show(H, TS, 91, 98)
end_doc = show(H, TS, 220, 226)
exit_doc = show(H, TS, 250, 256)
disp_old = show(B, TS, 261, 268)
disp_new = show(H, TS, 291, 298)
eq_old = show(B, TT, 30, 33)
decode_new = show(H, TT, 30, 59)
dispatch_test = show(H, TT, 145, 183)

TEMPLATE = r'''### Task 2: il flag `removed` nel record di collisione (Rust e TS)

Rapier segna con `REMOVED` lo `Stopped` di una coppia di cui un collider ha lasciato l'insieme dei collider (`rapier2d-0.34.0/src/geometry/mod.rs:84-91`, letto da `CollisionEvent::removed()` a `:167-173`). Lo emette solo `remove_collider` della narrow phase, `REMOVED` su un contatto e `REMOVED | SENSOR` su un'intersezione, e solo per le coppie il cui inizio era stato emesso (`src/geometry/narrow_phase.rs:338`: i siti a `:364`, `:376` e `:395`, dietro `start_event_emitted` a `:360`, `:372` e `:388`); lo `Stopped` di una separazione non lo porta (`src/geometry/contact_pair.rs:111` sui sensori, `:301` sui contatti), né uno `Started` (`:94`, `:285`), né gli eventi del CCD (`src/dynamics/ccd/ccd_solver.rs:612` e `:618`, solo `SENSOR`). `translate_collision` oggi lo perde (`physics.rs:499-514` dopo il Task 1), e quando l'entità sopravvive (un `DestroyCollider` o un `DestroyRigidBody`, un collider o un corpo sostituiti) è l'unico segnale che distingue una rimozione da una separazione. Il secondo commit della decisione 3 lo porta nel record al byte 10, al posto del primo byte di `_pad: [u8; 2]`: `_pad: u8` resta all'11 e il record resta di 12 byte, quindi non cambiano né lo stride né gli export (`engine_collision_events_ptr`/`_count`, `lib.rs:591-617`, «N × 12 bytes»). In TS diventa `CollisionEvent.removed`, letto dal parser condiviso `drainCollisionEvents` come `getUint8(off + 10) !== 0` (il `!== 0` resta compatibile coi bit per lato che il "Revisit if" della decisione prevede), e arriva in coda agli argomenti delle callback, che restano posizionali: `CollisionCallback = (entityA, entityB, isSensor, removed)`, `SensorCallback = (otherEntityId, removed)`. Una callback scritta con meno parametri resta assegnabile, quindi il codice degli utenti non cambia. `removed` è della coppia: non dice quale lato è uscito. Rapier conta come rimosso anche un collider disabilitato (`src/pipeline/physics_pipeline.rs:545-553`), ma Hyperion non ne disabilita nessuno (`set_enabled`: nessuna occorrenza in `crates/hyperion-core/src`). Il task non tocca `_init`, `memory` né l'iniezione di `_wasm` nei test: li riscrive il Task 8, che tiene il parser condiviso e l'argomento in coda.

**Files:** `crates/hyperion-core/src/physics.rs`, `tests/verify_physics.rs`, `ts/src/physics-api.ts`, `ts/src/physics-api.test.ts`. **Interfaces:** `HyperionCollisionEvent` passa da `_pad: [u8; 2]` a `pub removed: u8` (byte 10) più `pub _pad: u8` (byte 11), sempre 12 byte; `CollisionEvent` guadagna `removed: boolean`; `CollisionCallback` diventa `(entityA, entityB, isSensor, removed) => void` e `SensorCallback` `(otherEntityId, removed) => void`; consuma `cmd`/`spawn2d`/`body`/`collider`/`setpos`/`events` (`verify_physics.rs:13-51`), `teleport` (`:591-598`, l'aiutante di P19) e gli aiutanti del Task 1 `weightless_world`, `despawn`, `sensor`, `pair`, `overlapping_pair` e `collect`; produce gli aiutanti di test `record` e `records` (un evento come `(coppia, event_type, is_sensor, removed)`).

- [ ] **Step 1: i test che falliscono, in Rust.** In coda a `verify_physics.rs`, dopo la guardia p31 (`:1181` dopo il Task 1):
@@VAR_rust_tests@@
  p32 è il test j13 del giudice della decisione 3 (dimensione 12, `offset_of!(…, removed) == 10`, una separazione per `TeleportBody` a 0, `DestroyCollider` e il despawn a 1), con tre aggiunte: tutte e sei le vie che tolgono un collider (quelle di p20-p25: il giudice ne provava due), ciascuna già nel primo frame dopo il lotto, al primo tick, come vuole la garanzia della decisione; il collider sostituito sul posto, che nello stesso frame dà lo `Stopped` della rimozione con 1 e poi uno `Started` con 0 (il caso della guardia p31, ora col flag); la lista intera degli eventi, non i soli `Stopped`. p33 copre la via dei sensori, che in Rapier è un altro grafo (le intersezioni, `REMOVED | SENSOR`): un'uscita per teletrasporto porta 0, e così il rientro; l'uscita di una rimozione porta 1 qualunque lato sia uscito, la moneta raccolta o il giocatore distrutto. Sono i casi che leggerà `sensorVerdict` dell'harness (Task 11: `removed` falso sulle uscite per teletrasporto, vero sull'uscita per distruzione). La premessa di p33 non guarda il flag, così un difetto del flag cade su un'asserzione che lo nomina. Il mondo è `weightless_world` (regola P2).
- [ ] **Step 2: i test che falliscono, in TS.** In `physics-api.test.ts` le righe `:30-33`, i due `toEqual` e la chiusura del test e del `describe('drainCollisionEvents')`:
@@VAR_eq_old@@
  diventano, con un test nuovo in coda al `describe`:
@@VAR_decode_new@@
  Il terzo record scrive 2 nel byte 10, il valore che un bit per lato potrebbe dargli: inchioda il `!== 0`. Nelle quattro asserzioni sulle callback, `removed` arriva in coda: `toHaveBeenCalledWith(1, 2, false)` a `:92` diventa `toHaveBeenCalledWith(1, 2, false, false)`, `(3, 4, false)` a `:116` diventa `(3, 4, false, false)`, `(5); // other entity` a `:190` diventa `(5, false); // other entity, then removed`, e `(1); // other entity` a `:214` diventa `(1, false); // other entity, then removed` (`toHaveBeenCalledWith` confronta la lista intera degli argomenti). Prima di `it('onContactForce fires callback with direction'` (`:119`), un test nuovo, con l'iniezione di `_wasm` degli altri:
@@VAR_dispatch_test@@
  I tre record separano `removed` da `isSensor` (il primo: un contatto rimosso) e da `!started` (il terzo: un'uscita per separazione), così una callback che passi l'uno o l'altro al posto di `removed` cade (Step 7).
- [ ] **Step 3: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics` non compila, perché il campo non c'è:
@@BLK0@@
  entrambi con la nota «available fields are: `entity_a`, `entity_b`, `event_type`, `is_sensor`, `_pad`» (le righe sono `record` e l'`offset_of!` di p32). `npx --prefix ts vitest run --root ts src/physics-api.test.ts` dà `Tests  7 failed | 15 passed (22)`:
  - 'parses 12-byte events correctly': `expected { entityA: 10, entityB: 20, …(2) } to deeply equal { entityA: 10, entityB: 20, …(3) }`;
  - 'reads byte 10 as removed: any non-zero value, byte 11 ignored': `expected [ …(3) ] to deeply equal [ …(3) ]`, coi tre `removed` attesi e mancanti nel diff;
  - 'onCollisionStart fires callback on dispatch' e 'onCollisionEnd fires callback on dispatch': `expected "vi.fn()" to be called with arguments: [ 1, 2, false, false ]` e `[ 3, 4, false, false ]`;
  - 'passes removed last to the end and sensor-exit callbacks': `expected [ [ 3, 4, false ], …(2) ] to deeply equal [ [ 3, 4, false, true ], …(2) ]`;
  - 'onSensorEnter filters by entity ID' e 'onSensorEnter bidirectional check': `[ 5, false ]` e `[ 1, false ]`.
- [ ] **Step 4: il codice, in `physics.rs`.** La struct (`:187-196`, com'era a `b60ba08`):
@@VAR_struct_old@@
  diventa:
@@VAR_struct_new@@
  In `translate_collision` (`:509-511` dopo il Task 1):
@@VAR_tr_old@@
  diventa:
@@VAR_tr_new@@
  Il letterale del test `collision_event_has_is_sensor_field` (`:1919-1922` dopo il Task 1), che non compilerebbe più:
@@VAR_lit_old@@
  diventa:
@@VAR_lit_new@@
  Il test `collision_event_repr_c_size` (`:1910-1912`) resta com'è: 12 byte anche ora. `grep -rn '_pad: \[0; 2\]' crates/` non trova più nulla.
- [ ] **Step 5: il codice, in `physics-api.ts`.** L'interfaccia (`:33-38`):
@@VAR_iface_old@@
  diventa:
@@VAR_iface_new@@
  I tipi delle callback (`:55-57`):
@@VAR_types_old@@
  diventano:
@@VAR_types_new@@
  `drainCollisionEvents` (`:81-97`) guadagna il JSDoc del record:
@@VAR_drain_doc@@
  e, dopo `isSensor: dv.getUint8(off + 9) !== 0,` (`:93`), la riga `removed: dv.getUint8(off + 10) !== 0,`. `onCollisionEnd` (`:202`) e `onSensorExit` (`:226`) guadagnano il JSDoc:
@@VAR_end_doc@@
@@VAR_exit_doc@@
  In `_dispatch` (`:261-268`):
@@VAR_disp_old@@
  diventa:
@@VAR_disp_new@@
  `CollisionEvent` non ha altri costruttori nel repo (solo `drainCollisionEvents`; `index.ts:83-84` lo riesporta come tipo), e i tipi delle callback non sono esportati: nessun altro file cambia.
- [ ] **Step 6: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 51 passed; 0 failed`, con
@@BLK2@@
  e i dodici test del Task 1 invariati (`P30 churn: 200 Stopped, 200 Started, 0 misattributed, first None; map len 2 colliders 2`, `P31 events = [((0, 1), 1), ((0, 1), 0)]`). `npx --prefix ts vitest run --root ts src/physics-api.test.ts`: `Tests  22 passed (22)`. La matrice (lib/tutti i binari): 223/268 senza feature, 301/406 con `physics-2d` (404 + 2), 254/304 con `dev-tools`, 347/461 con tutte (459 + 2), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito; `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. `npm --prefix ts test`: 116 file, 2251 passati e 7 saltati (2249 + 2); `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` vuoto. Poi `scripts/preflight.sh`. Il mondo non pesa: con `length_unit` 1 in `weightless_world` p32 e p33 danno gli stessi record (51/51).
- [ ] **Step 7: la prova che i test mordono** (una mutazione alla volta sul verde dello Step 6, poi il verde; in Rust `cargo test -p hyperion-core --features physics-2d --test verify_physics`, in TS `npx --prefix ts vitest run --root ts src/physics-api.test.ts`):

  | Mutazione | Cade |
  |---|---|
  | R1: `removed` da `event.started()` invece che da `event.removed()` | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the re-entry`, `left: [((10, 11), 0, 1, 1)]`) |
  | R2: `removed` sempre 0 | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the collected coin's exit`, `left: [((10, 11), 1, 1, 0)]`) |
  | R3: `_pad` prima di `removed` nella struct | solo p32, sull'offset: `left: 11`, `right: 10` (il record resta di 12 byte, e i test lo leggono per nome) |
  | R4: `removed` da `event.sensor()` | p32 (`despawn: a removal`) e p33 (`an exit by teleport is not a removal`, `left: [((10, 11), 1, 1, 1)]`) |
  | R5: `removed` sempre 1 | p32 (`a separation is not a removal`, `left: [((0, 1), 1, 0, 1)]`) e p33 (`an exit by teleport is not a removal`) |
  | T1: `drainCollisionEvents` legge il byte 11 | 'reads byte 10 as removed…' e 'passes removed last…' (`[ [ 3, 4, false, false ], …(2) ]`) |
  | T2: `removed: false` nel parser | gli stessi due |
  | T3: `=== 1` invece di `!== 0` | solo 'reads byte 10 as removed…' (il terzo record, byte 10 a 2) |
  | T4: le callback di collisione senza `removed` | 'onCollisionStart…', 'onCollisionEnd…' e 'passes removed last…' (`[ [ 3, 4, false ], …(2) ]`) |
  | T5: le callback di collisione con `isSensor` al posto di `removed` | solo 'passes removed last…' (il primo record, un contatto rimosso: `[ [ 3, 4, false, false ], …(2) ]`) |
  | T6: le callback dei sensori senza `removed` | 'onSensorEnter filters by entity ID', 'onSensorEnter bidirectional check' e 'passes removed last…' (`[ [ 9 ], [ 8 ] ]`) |
  | T7: le callback dei sensori con `!started` al posto di `removed` | solo 'passes removed last…' (il terzo record, un'uscita per separazione: `[ [ 9, true ], [ 8, true ] ]`) |

  R2 è il record di prima col solo campo in più (il byte 10 resta 0, com'era in `_pad`), T2 il parser di prima con la sola chiave: i test cadono anche su un'aggiunta solo di forma. Il commit cambia un layout di memoria fra le due lingue: la decisione 3 ne affida la review a `protocol-sync-checker`, la cui lista (`.claude/agents/protocol-sync-checker.md:12-16`) non nomina i record degli eventi fisici, quindi il contesto della review gli chiede il confronto byte per byte fra `HyperionCollisionEvent` e `drainCollisionEvents`.
- [ ] **Step 8: commit**
@@BLK1@@
'''
BLOCKS = {'@@BLK0@@': ('', 'error[E0609]: no field `removed` on type `&HyperionCollisionEvent`\n    --> crates/hyperion-core/tests/verify_physics.rs:1195:48\nerror[E0609]: no field `removed` on type `HyperionCollisionEvent`\n    --> crates/hyperion-core/tests/verify_physics.rs:1208:61'), '@@BLK1@@': ('bash', 'git add crates/hyperion-core/src/physics.rs crates/hyperion-core/tests/verify_physics.rs ts/src/physics-api.ts ts/src/physics-api.test.ts\ngit commit -m "feat(8b): il flag removed nel record di collisione, al byte 10, e in coda alle callback" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"'), '@@BLK2@@': ('', 'P32 separated: [((0, 1), 1, 0, 0)]\nP32 despawn: [((0, 1), 1, 0, 1)]\nP32 spawn on a live id: [((0, 1), 1, 0, 1)]\nP32 CreateRigidBody on a live body: [((0, 1), 1, 0, 1)]\nP32 CreateCollider on a live collider, shape rejected: [((0, 1), 1, 0, 1)]\nP32 DestroyRigidBody: [((0, 1), 1, 0, 1)]\nP32 DestroyCollider: [((0, 1), 1, 0, 1)]\nP32 replaced: [((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)]\nP33 out [((10, 11), 1, 1, 0)], back [((10, 11), 0, 1, 0)], coin collected [((10, 11), 1, 1, 1)], player destroyed [((10, 11), 1, 1, 1)]')}
VARS = {'@@VAR_rust_tests@@': ('rust', 'rust_tests'), '@@VAR_eq_old@@': ('ts', 'eq_old'), '@@VAR_decode_new@@': ('ts', 'decode_new'), '@@VAR_dispatch_test@@': ('ts', 'dispatch_test'), '@@VAR_struct_old@@': ('rust', 'struct_old'), '@@VAR_struct_new@@': ('rust', 'struct_new'), '@@VAR_tr_old@@': ('rust', 'tr_old'), '@@VAR_tr_new@@': ('rust', 'tr_new'), '@@VAR_lit_old@@': ('rust', 'lit_old'), '@@VAR_lit_new@@': ('rust', 'lit_new'), '@@VAR_iface_old@@': ('ts', 'iface_old'), '@@VAR_iface_new@@': ('ts', 'iface_new'), '@@VAR_types_old@@': ('ts', 'types_old'), '@@VAR_types_new@@': ('ts', 'types_new'), '@@VAR_drain_doc@@': ('ts', 'drain_doc'), '@@VAR_end_doc@@': ('ts', 'end_doc'), '@@VAR_exit_doc@@': ('ts', 'exit_doc'), '@@VAR_disp_old@@': ('ts', 'disp_old'), '@@VAR_disp_new@@': ('ts', 'disp_new')}
md = TEMPLATE
for k, (lang, body) in BLOCKS.items():
    md = md.replace(k, code(lang, body))
for k, (lang, var) in VARS.items():
    md = md.replace(k, code(lang, globals()[var]))
assert '@@' not in md
out = pathlib.Path(P + '/task-02.md')
out.write_text(md)
print(len(md.encode()))
