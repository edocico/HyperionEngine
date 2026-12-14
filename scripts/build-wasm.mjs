#!/usr/bin/env node
/**
 * Zero-dependency WASM build script replacing `wasm-pack` (P5b).
 *
 * Usage:
 *   node scripts/build-wasm.mjs --out-dir ts/wasm --profile release [--features a,b] [--opt]
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    outDir: '',
    profile: 'release',
    features: '',
    opt: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      opts.outDir = argv[++i] ?? '';
    } else if (arg === '--profile') {
      opts.profile = argv[++i] ?? 'release';
    } else if (arg === '--features') {
      opts.features = argv[++i] ?? '';
    } else if (arg === '--opt') {
      opts.opt = true;
    } else {
      throw new Error(`Unknown argument '${arg}'`);
    }
  }
  if (!opts.outDir) {
    throw new Error('Missing required --out-dir <path>');
  }
  if (opts.profile !== 'release' && opts.profile !== 'dev') {
    throw new Error(`Invalid --profile '${opts.profile}', expected 'release' or 'dev'`);
  }
  return opts;
}

const STALE_WASM_PACK_FILES = [
  'hyperion_core_bg.wasm',
  'hyperion_core.js',
  'hyperion_core.d.ts',
  'hyperion_core_bg.wasm.d.ts',
  'package.json',
];

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = resolve(REPO_ROOT, opts.outDir);

  const cargoArgs = ['build', '-p', 'hyperion-core', '--target', 'wasm32-unknown-unknown'];
  if (opts.profile === 'release') {
    cargoArgs.push('--release');
  }
  if (opts.features.trim().length > 0) {
    cargoArgs.push('--features', opts.features.trim());
  }

  execFileSync('cargo', cargoArgs, { cwd: REPO_ROOT, stdio: 'inherit' });

  const profileDir = opts.profile === 'dev' ? 'debug' : 'release';
  const builtWasm = resolve(REPO_ROOT, 'target/wasm32-unknown-unknown', profileDir, 'hyperion_core.wasm');
  if (!existsSync(builtWasm)) {
    throw new Error(`Expected built WASM binary at ${builtWasm}`);
  }

  mkdirSync(outDir, { recursive: true });
  for (const stale of STALE_WASM_PACK_FILES) {
    const stalePath = resolve(outDir, stale);
    if (existsSync(stalePath)) {
      rmSync(stalePath, { force: true });
    }
  }

  const outWasm = resolve(outDir, 'hyperion_core.wasm');
  copyFileSync(builtWasm, outWasm);

  if (opts.opt) {
    try {
      execFileSync('wasm-opt', ['--version'], { stdio: 'ignore' });
    } catch {
      console.error('ERROR: wasm-opt not found on PATH. Install binaryen (macOS: brew install binaryen).');
      process.exit(1);
    }
    execFileSync('wasm-opt', ['-O3', '--strip-debug', '--enable-simd', outWasm, '-o', outWasm], {
      stdio: 'inherit',
    });
  }

  const bytes = readFileSync(outWasm);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length > 0) {
    const names = imports.map((imp) => `${imp.module}.${imp.name}`).join(', ');
    throw new Error(`Expected zero WASM host imports in ${relative(REPO_ROOT, outWasm)}, found: ${names}`);
  }
  const exports = WebAssembly.Module.exports(mod);
  if (!exports.some((ex) => ex.name === 'memory' && ex.kind === 'memory')) {
    throw new Error(`Missing linear 'memory' export in ${relative(REPO_ROOT, outWasm)}`);
  }

  const gzBytes = gzipSync(bytes).length;
  console.log(
    `Built ${relative(REPO_ROOT, outWasm)} (raw=${bytes.byteLength} B, gzip=${gzBytes} B, exports=${exports.length}, imports=0)`,
  );
}

main();
