#!/usr/bin/env node
/**
 * WASM binary size & deterministic Node micro-benchmark regression tracker (C11.6).
 *
 * Usage:
 *   node scripts/track-size-and-bench.mjs --update-baseline
 *   node scripts/track-size-and-bench.mjs --check
 *
 * Measures:
 * - All 5 release WASM binaries (raw & gzip bytes, CI hard gates, baseline delta).
 * - Deterministic 10,000-entity 2D velocity simulation (60 fixed ticks) on both
 *   `core` and `physics-lite` WASMs via `ts/dist-lib/node/index.js`.
 * - Appends a Markdown summary table to `$GITHUB_STEP_SUMMARY` when running in CI.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const BASELINE_PATH = resolve(REPO_ROOT, 'docs/benchmarks/baseline.json');

const UPDATE_BASELINE = process.argv.includes('--update-baseline');
const CHECK = process.argv.includes('--check') || !UPDATE_BASELINE;

const SIZE_TARGETS = [
  { key: 'core', rel: 'ts/wasm/hyperion_core.wasm', maxGzipBytes: 200 * 1024 },
  { key: 'core-dev', rel: 'ts/wasm-dev/hyperion_core.wasm', maxGzipBytes: null },
  { key: 'physics-lite', rel: 'ts/wasm-physics/lite/hyperion_core.wasm', maxGzipBytes: 95 * 1024, maxDeltaOverCoreBytes: 40 * 1024 },
  { key: 'physics-2d', rel: 'ts/wasm-physics/hyperion_core.wasm', maxGzipBytes: 400 * 1024 },
  { key: 'audio', rel: 'ts/wasm-audio/hyperion_audio.wasm', maxGzipBytes: 30 * 1024 },
];

const BENCH_ENTITIES = 10_000;
const BENCH_TICKS = 60;
const SIZE_REGRESSION_PCT = 0.05; // +5%
const SIZE_REGRESSION_MIN_BYTES = 4096; // +4 KiB floor

function buildSpawnAndVelocityBatch(entityCount) {
  // SpawnEntity (1): 8 B header + 4 B padded payload (1 B is_2d = 1) = 12 B
  // SetVelocity (6): 8 B header + 12 B payload (vx, vy, vz f32 LE) = 20 B
  const perEntity = 12 + 20;
  const buf = new ArrayBuffer(entityCount * perEntity);
  const view = new DataView(buf);
  let off = 0;
  for (let i = 1; i <= entityCount; i++) {
    // SpawnEntity
    view.setUint8(off + 0, 1);
    view.setUint8(off + 1, 0);
    view.setUint16(off + 2, 1, true);
    view.setUint32(off + 4, i, true);
    view.setUint8(off + 8, 1); // is_2d = true
    off += 12;

    // SetVelocity
    view.setUint8(off + 0, 6);
    view.setUint8(off + 1, 0);
    view.setUint16(off + 2, 12, true);
    view.setUint32(off + 4, i, true);
    view.setFloat32(off + 8, ((i % 17) - 8) * 0.25, true);
    view.setFloat32(off + 12, ((i % 13) - 6) * 0.25, true);
    view.setFloat32(off + 16, 0, true);
    off += 20;
  }
  return new Uint8Array(buf);
}

async function runMicroBench(loadEngineGlue, build, ceilingMsPerTick) {
  const { glue } = await loadEngineGlue(build);
  glue.engine_init();
  const batch = buildSpawnAndVelocityBatch(BENCH_ENTITIES);
  glue.engine_push_commands(batch);

  const t0 = performance.now();
  for (let t = 0; t < BENCH_TICKS; t++) {
    glue.engine_update(1 / 60);
  }
  const totalMs = performance.now() - t0;
  const msPerTick = totalMs / BENCH_TICKS;
  const stateHash = typeof glue.engine_state_hash === 'function'
    ? `0x${BigInt(glue.engine_state_hash()).toString(16)}`
    : null;
  const entityCount = typeof glue.engine_gpu_entity_count === 'function'
    ? Number(glue.engine_gpu_entity_count())
    : BENCH_ENTITIES;

  return {
    build,
    entities: entityCount,
    ticks: BENCH_TICKS,
    totalMs: Number(totalMs.toFixed(3)),
    msPerTick: Number(msPerTick.toFixed(4)),
    ceilingMsPerTick,
    stateHash,
  };
}

async function main() {
  const sizes = {};
  for (const target of SIZE_TARGETS) {
    const abs = resolve(REPO_ROOT, target.rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing WASM binary: ${target.rel}. Run scripts/preflight.sh --full first.`);
    }
    const bytes = readFileSync(abs);
    const gzipBytes = gzipSync(bytes).length;
    sizes[target.key] = {
      rawBytes: bytes.byteLength,
      gzipBytes,
      maxGzipBytes: target.maxGzipBytes,
      ...(target.maxDeltaOverCoreBytes !== undefined ? { maxDeltaOverCoreBytes: target.maxDeltaOverCoreBytes } : {}),
    };
  }

  const coreGzip = sizes.core.gzipBytes;
  sizes['physics-lite'].deltaOverCoreGzipBytes = sizes['physics-lite'].gzipBytes - coreGzip;

  const nodeEntry = resolve(TS_ROOT, 'dist-lib/node/index.js');
  if (!existsSync(nodeEntry)) {
    throw new Error(`Missing ${nodeEntry}. Run: npm --prefix ts run build:lib`);
  }
  const { loadEngineGlue } = await import(pathToFileURL(nodeEntry).href);

  const benchmarks = {
    core_10k_60ticks: await runMicroBench(loadEngineGlue, 'core', 25),
    physics_lite_10k_60ticks: await runMicroBench(loadEngineGlue, 'physics-lite', 40),
  };

  const report = {
    schemaVersion: 1,
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    sizes,
    benchmarks,
  };

  const errors = [];

  // Hard CI gates
  for (const target of SIZE_TARGETS) {
    const s = sizes[target.key];
    if (target.maxGzipBytes !== null && s.gzipBytes > target.maxGzipBytes) {
      errors.push(`${target.key}: gzip ${s.gzipBytes} B exceeds hard gate ${target.maxGzipBytes} B`);
    }
    if (target.maxDeltaOverCoreBytes !== undefined && s.deltaOverCoreGzipBytes > target.maxDeltaOverCoreBytes) {
      errors.push(
        `${target.key}: delta over core ${s.deltaOverCoreGzipBytes} B exceeds hard gate ${target.maxDeltaOverCoreBytes} B`,
      );
    }
  }

  for (const [label, b] of Object.entries(benchmarks)) {
    if (b.entities !== BENCH_ENTITIES) {
      errors.push(`${label}: expected ${BENCH_ENTITIES} live entities, got ${b.entities}`);
    }
    if (b.msPerTick > b.ceilingMsPerTick) {
      errors.push(`${label}: ${b.msPerTick} ms/tick exceeds CI ceiling ${b.ceilingMsPerTick} ms/tick`);
    }
  }

  if (UPDATE_BASELINE) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(BASELINE_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Updated baseline: ${BASELINE_PATH}`);
  } else if (CHECK) {
    if (!existsSync(BASELINE_PATH)) {
      errors.push(`Missing baseline file: ${BASELINE_PATH}`);
    } else {
      const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
      for (const target of SIZE_TARGETS) {
        const prev = baseline.sizes?.[target.key]?.gzipBytes;
        const cur = sizes[target.key].gzipBytes;
        if (typeof prev === 'number') {
          const allowed = prev + Math.max(SIZE_REGRESSION_MIN_BYTES, Math.round(prev * SIZE_REGRESSION_PCT));
          if (cur > allowed) {
            errors.push(`${target.key}: gzip regression ${prev} B -> ${cur} B (allowed max ${allowed} B)`);
          }
        }
      }
      for (const [label, b] of Object.entries(benchmarks)) {
        const prevHash = baseline.benchmarks?.[label]?.stateHash;
        if (prevHash && b.stateHash && prevHash !== b.stateHash) {
          errors.push(`${label}: determinism hash drift ${prevHash} -> ${b.stateHash}`);
        }
      }
    }
  }

  // Optional GitHub Actions summary
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = [
      '### WASM Size & Micro-Benchmark Summary',
      '',
      '| Build | Raw (B) | Gzip (B) | Gzip (KiB) | Hard Gate (KiB) |',
      '|---|---:|---:|---:|---:|',
      ...SIZE_TARGETS.map((t) => {
        const s = sizes[t.key];
        const gate = t.maxGzipBytes ? (t.maxGzipBytes / 1024).toFixed(0) : 'optional';
        return `| \`${t.key}\` | ${s.rawBytes} | ${s.gzipBytes} | ${(s.gzipBytes / 1024).toFixed(2)} | ${gate} |`;
      }),
      '',
      '| Benchmark | Entities | Ticks | Total (ms) | ms/tick | Ceiling | Hash |',
      '|---|---:|---:|---:|---:|---:|---|',
      ...Object.entries(benchmarks).map(
        ([k, b]) =>
          `| \`${k}\` | ${b.entities} | ${b.ticks} | ${b.totalMs} | ${b.msPerTick} | ${b.ceilingMsPerTick} | \`${b.stateHash ?? 'n/a'}\` |`,
      ),
      '',
    ];
    appendFileSync(summaryPath, `${lines.join('\n')}\n`);
  }

  console.log(JSON.stringify({ ok: errors.length === 0, ...report, ...(errors.length ? { errors } : {}) }, null, 2));
  if (errors.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
