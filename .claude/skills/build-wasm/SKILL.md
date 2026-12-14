---
name: build-wasm
description: Rebuild Rust to WASM and start dev server
---

Execute the WASM rebuild pipeline:

1. `cargo test -p hyperion-core` — verify Rust tests pass first
2. `npm --prefix ts run build:wasm` — compile Rust to pure C-ABI WASM (`ts/wasm/hyperion_core.wasm`)
3. `npm --prefix ts run check:wasm-exports` — verify zero WASM imports and export parity
4. `npx --prefix ts tsc -p ts/tsconfig.json --noEmit` — ensure TypeScript compiles cleanly
5. Ask user if they want to start the dev server (`npm --prefix ts run dev`)
