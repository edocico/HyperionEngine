# Contributing to Hyperion Engine

Thank you for contributing to Hyperion Engine.

## Pinned Toolchain

| Tool | Version / Requirement | Notes |
|---|---|---|
| Rust | `1.97.1` (`rust-toolchain.toml`) | Includes `wasm32-unknown-unknown`, `clippy`, `rustfmt` (`rustup` auto-installs) |
| Node.js | `24` dev (`.nvmrc`, `.node-version`), `>=20` consumer | `ts/.npmrc` sets `engine-strict=true` |
| `binaryen` (`wasm-opt`) | `>=126` (macOS: `brew install binaryen`, Linux: `apt install binaryen`) | Used by `build:wasm:*:release` |
| `naga-cli` | `30.0.1` (`cargo install naga-cli --version 30.0.1 --locked`) | Validates active + composed WGSL shaders |

## Repository Layout

- `crates/hyperion-core/` — Rust ECS/simulation/physics/snapshot crate compiled to WASM (`core`, `core-dev`, `physics-lite`, `physics-2d`).
- `crates/hyperion-audio/` — Zero-dependency Rust/WASM real-time DSP kernel for `AudioWorklet`.
- `protocol/protocol.json` — Single Source of Truth (SSOT) for opcodes, payload sizes, bitmasks, and WASM export arities.
- `ts/` — TypeScript runtime, WebGPU renderer, verification harness, and publishable npm package (`hyperion-engine`).
- `scripts/` — Zero-dependency build, protocol generator, WASM export checker, packaging/bundler smoke tests, benchmark tracker, and Playwright E2E runner.
- `examples/` — Standalone consumer apps (`game-arcade`, `canvas-editor`, `desktop-tauri`).

## Setup & Common Commands

Run all commands from the repository root:

```bash
# Install TypeScript dependencies
npm --prefix ts ci

# Standard validation (Rust feature matrix + clippy + TS + Vitest + Vite + Naga + protocol check)
bash scripts/preflight.sh

# Full validation (+ 5 release WASM builds, size/export gates, real-WASM Vitest, dist-lib, pack-smoke)
bash scripts/preflight.sh --full

# Regenerate / check protocol SSOT (Rust / TS / WGSL)
npm --prefix ts run gen:protocol
npm --prefix ts run check:protocol

# Multi-bundler smoke test (Vite 6, Webpack 5, Rollup 4, esbuild, Next.js 15, Vanilla ESM + examples)
npm --prefix ts run test:bundlers

# API documentation
npm --prefix ts run docs:ts     # TypeDoc -> ts/docs-api/
npm --prefix ts run docs:rust   # cargo doc -D warnings -> target/doc/

# WASM size & micro-benchmark regression check
npm --prefix ts run bench:track -- --check

# WebGPU E2E runner (uses local Chrome on macOS or SwiftShader with --ci)
node scripts/e2e-webgpu.mjs --full-matrix
```

## Engineering Rules

1. **Zero runtime TypeScript dependencies:** `ts/package.json` `dependencies` must stay strictly `{ "@webgpu/types": "^0.1.71" }`.
2. **Test-first (TDD):** Write a failing test first, verify RED, then implement the minimal fix to reach GREEN.
3. **WASM size gates:** `core <= 200 KiB`, `physics-lite <= 95 KiB` (`delta <= 40 KiB`), `physics-2d <= 400 KiB`, `audio <= 30 KiB` gzipped.
4. **No unsolicited formatters:** Do not run `cargo fmt` or add ESLint/Prettier; keep diffs focused on your task.
5. **Protocol SSOT:** Whenever modifying opcodes, payload layouts, or WASM exports, edit `protocol/protocol.json` and run `npm --prefix ts run gen:protocol`.
6. **Public API parity:** Standalone files `ts/README.md`, `ts/CHANGELOG.md`, and `ts/LICENSE` must remain byte-for-byte mirrors of the repository root files (verified by `ts/src/package-exports.test.ts`).
7. **Live WebGPU check:** Headless unit tests cannot detect WebGPU validation errors. Run `node scripts/e2e-webgpu.mjs --full-matrix` or the dev harness (`npm --prefix ts run dev`) after any rendering, shader, or bridge change.
