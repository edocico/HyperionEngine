# Evidenza GPU e Chiusura — Milestone `C5`

- **Branch:** `feat/c5-vectors-text-lighting-particles` (da `master @ 40a6a60`)
- **Data:** 2026-12-19
- **Host / Adapter GPU:** macOS — Apple Silicon (`apple / metal-3 / 0x0000`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](../../2026-12-15-competitive-readiness-roadmap.md)
- **Piano esecutivo:** [`docs/plans/2026-12-19-c5-vectors-text-lighting-particles-plan.md`](../../2026-12-19-c5-vectors-text-lighting-particles-plan.md)

## Commit sul branch

- `3e6861d` — `feat(c5): primitive vettoriali 2D, Gradient 2.0 OkLab, Line/BoxShadow 2.0 e MeshHandle 2D`
- `c480115` — `feat(c5): Testo MSDF 2.0, TextManager, rich layout, hit-test e atlas glifi dinamici runtime`
- `25fcda7` — `feat(c5): Lighting 2.0 con normal/specular/emissive, GI Radiance Cascades, maschere separate e cookie mipmaps`
- `c31ca4f` — `feat(c5): Particelle GPU 2.0 nel RenderGraph con indirect draw, flipbook, blend additivo, forme, curve e forze`
- `f11b6cc` — `test(c5): suite integrazione C5 e 10 check GPU live`

## Deviazioni approvate dal Masterplan (invariate)

Nessuna nuova deviazione introdotta da `C5`. Restano attive e preservate le deviazioni già approvate: `5A` (WebGPU-Only), `2` (Binary Protocol v2), `1` (default spawn `'2d'`), `3` (architettura texture ibrida 2 corsie), `4` (estendibilità grafica dual-level + parità Mode A; `"set-debug-overlay"` rimosso).

## Risultati `scripts/preflight.sh --full` (`16/16` PASS su `f11b6cc` pre-edit doc)

Comando: `caffeinate -dimsu bash scripts/preflight.sh --full` → `exit 0` (**16/16**).

| Gate | Risultato |
|---|---|
| `[01]` Rust (nessuna feature) | `137` unit + `53` integ (`190` ok) |
| `[02]` Rust (`physics-2d`) | `211` unit + `144` integ (`355` ok) |
| `[03]` Rust (`dev-tools`) | `139` unit + `53` integ (`192` ok) |
| `[04]` Rust (tutte le feature) | `214` unit + `156` integ (`370` ok) |
| `[05]` Clippy | `0` warning |
| `[06]`–`[07]` WASM core release | `131,066 B` raw / `48.37 kB` gzip (`< 200 KB`) |
| `[08]`–`[09]` WASM physics release | `827,641 B` raw / `326.70 kB` gzip (`< 400 KiB`) |
| `[10]` Gate export core vs physics | OK |
| `[11]` TypeScript `tsc --noEmit` | `0` errori (confermato anche dopo gli ultimi edit sui check `SCENE_CLEAR_LINEAR`) |
| `[12]` Vitest | `160` file passati, `2,857` passed / `7` skipped (`2,864` totali) |
| `[13]` Vite bundle build | OK (`dist/` con due `.wasm` core/physics + Basis transcoder) |
| `[14]` `build:lib` + `pack-smoke` | `ok: true`, `tarballBytes: 1,285,446`, `tarballFileCount: 143` |
| `[15]` Naga WGSL validation | `31/31 valid (naga)` (inclusi `radiance-cascades.wgsl`, `particle-simulate.wgsl`, `particle-render.wgsl`, 11 primitive + uber) |
| `[16]` Protocollo SSOT | `OK: MAX_COMMAND_TYPE=134, top=133, exports=87`, `RENDER_WORKER_COMMANDS = 53` |

## Verifica GPU live su Apple Metal-3 (`chrome-devtools-gpu`)

Server Vite fresco su `http://localhost:5173`, `anti-reload-init.js` come `initScript`, `tab-runner.js` inline su tutti e 6 gli URL.

| URL | Primitives | Scene Graph | Input | Audio | Particles | Rendering FX | Lighting | Debug Tools | Lifecycle | 2D Twins | Physics | Fail | Errori WebGPU/Leak |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `?mode=B&bench` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `6/7 · 1 skip` | — | `0` | `0` |
| `?mode=C&bench` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `7/7` | — | `0` | `0` |
| `?mode=A&bench` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `6/7 · 1 skip` | — | `0` | `0` |
| `?mode=auto&bench` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `6/7 · 1 skip` | — | `0` | `0` |
| `?physics&mode=B` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `6/7 · 1 skip` | `9/10 · 1 skip` | `0` | `0` |
| `?physics&mode=A` | `26/27 · 1 skip` | `5/5` | `2/6 (4 pending)` | `4/4` | `7/7` | `15/15` | `22/22` | `7/7` | `6/6` | `6/7 · 1 skip` | `9/10 · 1 skip` | `0` | `0` |

### Stato dei 10 nuovi check live `C5:` (verificati `✓` in B, C, A e `auto`)

1. `C5: RoundedRect + CircleArc + NineSlice` — `✓` (verifica pixel `scene-hdr` in B/C)
2. `C5: Gradient2 OkLab + Line2 + BoxShadow2` — `✓` (verifica pixel `scene-hdr` in B/C)
3. `C5: Mesh2D polygon/svgPath` — `✓` (verifica pixel `scene-hdr` incl. foro poligono trasparente in B/C)
4. `C5: TextManager rich + DynamicGlyphAtlas` — `✓`
5. `C5: Normal + Specular + Emissive HDR` — `✓` (verifica pixel `scene-hdr` in B/C)
6. `C5: Opt-in lit vectors + separate masks` — `✓` (verifica pixel `scene-hdr` in B/C)
7. `C5: GI Radiance Cascades backend` — `✓`
8. `C5: ParticlePass in RenderGraph + additive + burst` — `✓`
9. `C5: Particle shapes + color/size stops + forces` — `✓`
10. `C5: Particle update/pause/resume/stop lifecycle` — `✓`

### Note console

- Nessun errore di validazione WebGPU, nessuno shader fallito, nessuna segnalazione LeakDetector su tutti e 6 gli URL.
- Presente il solo `404` standard di risorsa asset del dev server / harness e il warning noto `[Hyperion] WASM rejected/dropped ring commands: rejectedCommands=1, droppedCommandBytes=0.` emesso dai test intenzionali di rifiuto comando del harness (`?mode=B&bench`, `?physics&mode=A`).

## Non verificato

- Test interattivi manuali della tab `Input` (`4` check `⏳` che attendono eventi tastiera/mouse reali).
- Benchmark di frame-time su hardware Linux/AMD Phoenix1 e mobile Android/Safari.
