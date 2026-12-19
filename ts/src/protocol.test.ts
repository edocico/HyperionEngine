import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — zero-dep Node ESM script tested directly under Vitest
import { loadSchema, validateSchema, renderRustProtocol, renderTsProtocol, renderPhysicsExportsTs, patchWgslSource, parseRustWasmExports, verifyProtocol, WGSL_TARGETS } from '../../scripts/gen-protocol.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('protocol SSOT generator & schema contracts (P5)', () => {
  it('validates protocol/protocol.json cleanly and produces deterministic outputs', () => {
    const schema = loadSchema(REPO_ROOT);
    expect(() => validateSchema(schema)).not.toThrow();

    expect(renderRustProtocol(schema)).toBe(renderRustProtocol(schema));
    expect(renderTsProtocol(schema)).toBe(renderTsProtocol(schema));
    expect(renderPhysicsExportsTs(schema)).toBe(renderPhysicsExportsTs(schema));
  });

  it('rejects non-contiguous command IDs, oversized payloads, duplicate export names, and overlapping bitfields', () => {
    const base = loadSchema(REPO_ROOT);

    const gapCmds = structuredClone(base);
    gapCmds.commands[5].id = 99;
    expect(() => validateSchema(gapCmds)).toThrow(/command/i);

    const bigPayload = structuredClone(base);
    bigPayload.commands[1].payloadBytes = 17;
    expect(() => validateSchema(bigPayload)).toThrow(/payload/i);

    const dupExport = structuredClone(base);
    dupExport.wasmExports.push({ ...dupExport.wasmExports[0] });
    expect(() => validateSchema(dupExport)).toThrow(/duplicate.*wasmExport/i);

    const overlapMeta = structuredClone(base);
    overlapMeta.renderMeta.hiddenBit = 6; // collides with primTypeBits (0..6)
    expect(() => validateSchema(overlapMeta)).toThrow(/renderMeta/i);

    const overlapTex = structuredClone(base);
    overlapTex.textureHandle.nearestBit = 29; // collides with generation [19..29]
    expect(() => validateSchema(overlapTex)).toThrow(/textureHandle/i);

    const dupRenderCmd = structuredClone(base);
    dupRenderCmd.renderWorkerProtocol.commands.push(dupRenderCmd.renderWorkerProtocol.commands[0]);
    expect(() => validateSchema(dupRenderCmd)).toThrow(/renderWorkerProtocol\.commands/i);

    const dupRenderEvt = structuredClone(base);
    dupRenderEvt.renderWorkerProtocol.events.push(dupRenderEvt.renderWorkerProtocol.events[0]);
    expect(() => validateSchema(dupRenderEvt)).toThrow(/renderWorkerProtocol\.events/i);
  });

  it('emits RenderWorker Command Channel enums/constants from renderWorkerProtocol (P8b)', () => {
    const schema = loadSchema(REPO_ROOT);
    expect(schema.renderWorkerProtocol.commands).toContain('camera-update');
    expect(schema.renderWorkerProtocol.commands).toContain('load-texture');
    expect(schema.renderWorkerProtocol.commands).toContain('debug-probe-pixels');
    expect(schema.renderWorkerProtocol.events).toContain('texture-result');
    expect(schema.renderWorkerProtocol.events).toContain('gpu-uncaptured-error');
    const tsOut = renderTsProtocol(schema);
    expect(tsOut).toContain('export const RENDER_WORKER_COMMANDS = [');
    expect(tsOut).toContain('export type RenderWorkerCommandType =');
    expect(tsOut).toContain('export const RENDER_WORKER_EVENTS = [');
    expect(tsOut).toContain('export type RenderWorkerEventType =');
  });

  it('keeps ts/src/physics-exports.ts import-free and enum-free for Node type-stripping', () => {
    const schema = loadSchema(REPO_ROOT);
    const content = renderPhysicsExportsTs(schema);
    expect(content).not.toMatch(/^\s*import\s+/m);
    expect(content).not.toMatch(/\bconst\s+enum\b|\benum\s+/);
  });

  it('parses every #[unsafe(no_mangle)] pub extern "C" fn export and parameter arity from crates/hyperion-core/src/lib.rs', () => {
    const libRs = readFileSync(join(REPO_ROOT, 'crates/hyperion-core/src/lib.rs'), 'utf8');
    const parsed = parseRustWasmExports(libRs);
    const byName = new Map<string, number>();
    for (const e of parsed) {
      if (byName.has(e.name)) {
        // Mutually exclusive #[cfg] backends (physics-2d vs physics-lite) must agree on arity.
        expect(byName.get(e.name), `arity mismatch across cfg-gated ${e.name}`).toBe(e.arity);
      } else {
        byName.set(e.name, e.arity);
      }
    }
    const schema = loadSchema(REPO_ROOT);
    expect(byName.size).toBe(schema.wasmExports.length);
    const raycast = parsed.find((e: { name: string }) => e.name === 'engine_physics_raycast');
    expect(raycast).toEqual({ name: 'engine_physics_raycast', arity: 9 });
  });

  it('verifyProtocol reports green on committed generated files, WGSL fenced blocks, and lib.rs exports', () => {
    const res = verifyProtocol(REPO_ROOT);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it('mutation: detects payload drift, WGSL fenced constant drift, and lib.rs export arity drift', () => {
    const schema = loadSchema(REPO_ROOT);
    const files: Record<string, string> = {
      'crates/hyperion-core/src/protocol_gen.rs': renderRustProtocol(schema),
      'ts/src/protocol.generated.ts': renderTsProtocol(schema),
      'ts/src/physics-exports.ts': renderPhysicsExportsTs(schema),
      'crates/hyperion-core/src/lib.rs': readFileSync(join(REPO_ROOT, 'crates/hyperion-core/src/lib.rs'), 'utf8'),
    };
    for (const { path, section } of WGSL_TARGETS) {
      const raw = readFileSync(join(REPO_ROOT, path), 'utf8');
      files[path] = patchWgslSource(raw, section, schema, path);
    }

    // 1. Mutate TS file directly (simulating manual edit to generated file)
    const maxCmd = Math.max(...schema.commands.map((c: { id: number }) => c.id)) + 1;
    const mutatedTs: Record<string, string> = {
      ...files,
      'ts/src/protocol.generated.ts': files['ts/src/protocol.generated.ts'].replace(`MAX_COMMAND_TYPE = ${maxCmd}`, 'MAX_COMMAND_TYPE = 99'),
    };
    const r1 = verifyProtocol(REPO_ROOT, { schema, readFile: (rel: string) => mutatedTs[rel] });
    expect(r1.ok).toBe(false);
    expect(r1.errors.join('\n')).toContain('ts/src/protocol.generated.ts');

    // 2. Mutate WGSL fenced constant
    const mutatedWgsl: Record<string, string> = {
      ...files,
      'ts/src/shaders/cull.wgsl': files['ts/src/shaders/cull.wgsl'].replace('const NUM_PRIM_TYPES: u32 = 12u;', 'const NUM_PRIM_TYPES: u32 = 13u;'),
    };
    const r2 = verifyProtocol(REPO_ROOT, { schema, readFile: (rel: string) => mutatedWgsl[rel] });
    expect(r2.ok).toBe(false);
    expect(r2.errors.join('\n')).toContain('ts/src/shaders/cull.wgsl');

    // 3. Mutate lib.rs export arity
    const mutatedLib: Record<string, string> = {
      ...files,
      'crates/hyperion-core/src/lib.rs': files['crates/hyperion-core/src/lib.rs'].replace(
        'pub extern "C" fn engine_tick_count(handle: u32) -> u64',
        'pub extern "C" fn engine_tick_count(handle: u32, extra: u32) -> u64',
      ),
    };
    const r3 = verifyProtocol(REPO_ROOT, { schema, readFile: (rel: string) => mutatedLib[rel] });
    expect(r3.ok).toBe(false);
    expect(r3.errors.join('\n')).toContain('engine_tick_count');
  });
});
