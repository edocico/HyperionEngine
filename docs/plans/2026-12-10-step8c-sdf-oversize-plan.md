# Piano Passo 8c — Padding SDF (`sdfOversize`) e uscita dall'SDF per luci fuori schermo

**Branch:** `feat/step8c-sdf-oversize` (da `master` @ `f3c23e4` + commit piano/decisioni)
**Riferimenti:**
- Decisioni §2 e criterio d'uscita §3 (riga `8c`): `docs/plans/2026-09-27-open-items-round-plan.md`
- Design illuminazione 2D §6.2 (E2), §13.2, §17.1: `docs/plans/2026-08-04-phase17-lighting-2d-design.md`
- Evidenza pop al bordo (Passo 6): `docs/plans/assets/2026-09-30-step6/edge-pop-m2-B.json` (`W = 35.56`, `maxPop = 0.9995` sul `100%` a `range = 100`)

---

## Architettura in breve

1. **Geometria SDF separata dal `light-buffer` (`ts/src/render/sdf-geometry.ts`):**
   - `light-buffer` resta a `halfResolution(canvasW, canvasH)` (`[bufWidth, bufHeight]`).
   - `light-seed`, `light-sdf-a`, `light-sdf-b` crescono con `LightingQuality.sdfOversize` (`>= 1`, default `1.0`):
     `pad = oversize > 1 ? max(1, Math.round(buf * (oversize - 1))) : 0`, `sdfDim = bufDim + 2 * pad`, clampato a `maxTextureDimension2D`.
   - `scaleX = sdfWidth / bufWidth`, `scaleY = sdfHeight / bufHeight` (`1.0` esatto quando `pad === 0`).
   - `widenViewProjection(vp, scaleX, scaleY)` divide le righe 0 e 1 di una `viewProjection` ortografica per `scaleX` e `scaleY`.
2. **Culling occluder per tipo in CPU (`ts/src/render/light-groups.ts`):**
   - Luci e receiver restano sul frustum del viewport; gli occluder (`CASTS_SHADOW`, tipi `0..5`) sono testati sul frustum SDF allargato (`extractFrustumPlanes(widenViewProjection(...))`).
   - `LightGroups` espone `occluderOrder: Uint32Array` e `occluderRanges: ReadonlyArray<readonly [number, number]>` (`6` entry).
3. **`OccluderSeedStage`, `LightAccumStage`, `LightGroupsPass` e `light-accum.wgsl`:**
   - `OccluderSeedStage` rimpiazza `'visible-indices'`/`'indirect-args'` con uno storage buffer privato grow-only `'occluder-order'` (`drawIndexed(6, count, 0, 0, firstInstance)`) e allarga `CameraUniform` (`viewProjection` e `viewportWidth/Height`) per preservare gli spessori di `line.wgsl`.
   - `LightUniform` passa da `80` a `96` byte (`bufWidth`, `bufHeight`, `sdfPadX`, `sdfPadY` come 4 `f32` senza gap); `toSdfTexel(uv)` rimappa UV `[0,1]` del viewport in texel SDF; `binding 5` (`sdf`) passa a solo `FRAGMENT`; `directionalRay` e `sourceRadius` usano `(bufWidth, bufHeight)`.
   - `pointShadow` calcola `dist`, usa `dist` reale per `angle`, e taglia la marcia con `min(dist, exitDistance(origin, dir, fsize))`.
4. **Harness & Banco GPU:**
   - `ts/src/demo/lighting-oversize.ts` (`OVERSIZE_SCENE = [-200, 0]`): `'SDF oversize casts off-screen shadow'` + `'Off-screen point light stops at SDF exit'` (Lighting `16 → 18` check; harness `68 → 70` default / `78 → 80` `?physics`).
   - `docs/plans/assets/2026-12-10-step8c-oversize-bench.js`: `regress`, `offscreen`, `oversize`, `cost` (`1.0` vs `1.1` vs `1.2`).

---

## Task sequenziali (TDD)

- **Task 0:** Eliminazione branch locale `feat/step8b-physics-wiring` (fatto), registrazione decisioni §2 + piano su `master`, commit `docs(8c): decisioni §2 e piano del passo 8c (sdfOversize e uscita SDF)`, checkout `feat/step8c-sdf-oversize`.
- **Task 1 (TDD):** `ts/src/render/sdf-geometry.test.ts` (RED) → `ts/src/render/sdf-geometry.ts` (GREEN) + modello CPU di riferimento (`toSdfTexel`, `pointShadow` exit, `sunShadow` oversize).
- **Task 2 (TDD):** Test RED → GREEN per `lighting-backend.ts` (`sdfOversize` supportato), `light-groups.ts` (`occluderOrder`/`occluderRanges`, frustum SDF allargato), `lighting-api.ts` + `hyperion.ts` (`_init` con `canvasSize`).
- **Task 3 (TDD):** Test RED → GREEN per `render-pass.ts`, `occluder-seed-stage.ts`, `light-accum.wgsl`, `light-accum-stage.ts`, `light-groups-pass.ts`, `renderer.ts`; validazione shader con `naga ts/src/shaders/light-accum.wgsl`.
- **Task 4 (TDD):** `ts/src/demo/lighting-oversize.test.ts` (RED) → `ts/src/demo/lighting-oversize.ts` + wiring in `demo/lighting.ts` + aggiornamento `demo/lighting-directional.ts:278` (GREEN).
- **Task 5:** Banco `docs/plans/assets/2026-12-10-step8c-oversize-bench.js` + verifica GPU reale su AMD Phoenix1 (`chrome-devtools-gpu`: harness B/C/A + `?physics` B + 4 task del banco), evidenze salvate in `docs/plans/assets/2026-12-10-step8c/` con 0 path locali.
- **Task 6:** Aggiornamento §13.2/§17.1 del design 17, `CLAUDE.md`, `PROJECT_ARCHITECTURE.md`, `.claude/skills/gpu-check/SKILL.md`; 3 review parallele (`wgsl-validator` + `webgpu-pass-reviewer`, `harness-check-auditor`, `claude-md-auditor` + criteri d'uscita); fix; `scripts/preflight.sh --full` + `naga`; merge `--no-ff` in `master`; chiusura §3/§4 e copia memoria su `master`; `git push origin master` e rapporto finale in italiano.
