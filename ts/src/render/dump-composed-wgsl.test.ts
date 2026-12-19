import { describe, it, expect } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRIMITIVE_LIBRARIES } from './primitive-shaders';
import { composedPrimitiveModules } from './primitive-pieces.fixture';
import transparentGatherSource from '../shaders/transparent-gather.wgsl?raw';
import transparentSortSource from '../shaders/transparent-sort.wgsl?raw';
import cullSource from '../shaders/cull.wgsl?raw';
import { prepareShaderSource } from './passes/cull-pass';
import { composeVectorModules, VECTOR_PRIMITIVE_NAMES, VECTOR_PRIMITIVE_TYPES } from './vector-shaders';
import preludeSource from '../shaders/primitives/prelude.wgsl?raw';

// Dumps every WGSL module the engine composes, so a validator outside the
// browser can read it: `scripts/validate-wgsl-naga.mjs` runs naga (Firefox's
// WGSL front-end) on the directory. Nothing is written unless DUMP_WGSL_DIR
// names that directory (absolute path):
//
//   D="$(mktemp -d)" && DUMP_WGSL_DIR="$D" npx --prefix ts vitest run --root ts src/render/dump-composed-wgsl.test.ts \
//     && node scripts/validate-wgsl-naga.mjs "$D"
//
// The pieces come from the shared test fixture (primitive-pieces.fixture.ts),
// composed with the real composer: the modules the GPU compiles.

const DUMP_DIR = process.env.DUMP_WGSL_DIR;

/** Every composed module, by the file name it is dumped under. */
function composedModules(): Array<[file: string, code: string]> {
  const modules = composedPrimitiveModules();
  const vectorMods = composeVectorModules(preludeSource);
  return [
    ...PRIMITIVE_LIBRARIES.map((lib): [string, string] => [`type-${lib.type}-${lib.name}.wgsl`, modules[`composed ${lib.name}`]]),
    ['uber.wgsl', modules['composed uber']],
    ...VECTOR_PRIMITIVE_TYPES.map((t): [string, string] => [`type-${t}-${VECTOR_PRIMITIVE_NAMES[t]}.wgsl`, vectorMods[t]]),
  ];
}

describe('composed WGSL modules for external validators', () => {
  it('one module per primitive library plus the uber and C5 vector primitives, each named once', () => {
    const files = composedModules().map(([file]) => file);
    expect(files).toEqual([
      'type-0-quad.wgsl', 'type-1-line.wgsl', 'type-2-msdf-text.wgsl',
      'type-3-bezier.wgsl', 'type-4-gradient.wgsl', 'type-5-box-shadow.wgsl', 'uber.wgsl',
      'type-7-rounded-rect.wgsl', 'type-8-circle-arc.wgsl', 'type-9-nine-slice.wgsl',
      'type-10-gradient2.wgsl', 'type-11-mesh2d.wgsl',
    ]);
    for (const [, code] of composedModules()) expect(code.trim()).not.toBe('');
  });

  it.skipIf(!DUMP_DIR)('writes them to DUMP_WGSL_DIR', () => {
    const dir = DUMP_DIR!;
    mkdirSync(dir, { recursive: true });
    for (const [file, code] of composedModules()) writeFileSync(join(dir, file), code);
    expect(composedModules()).toHaveLength(12);
  });
});

// Passo 3: the two sort kernels plus preprocessed non-subgroup cull kernel, for `naga`.
describe.skipIf(!process.env.DUMP_WGSL_DIR)('dump the transparent-sort and cull kernels (naga)', () => {
  it('writes transparent-gather.wgsl, transparent-sort.wgsl, and cull-atomic.wgsl', () => {
    const dir = process.env.DUMP_WGSL_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transparent-gather.wgsl'), transparentGatherSource);
    writeFileSync(join(dir, 'transparent-sort.wgsl'), transparentSortSource);
    const cullAtomic = prepareShaderSource(cullSource, false);
    writeFileSync(join(dir, 'cull-atomic.wgsl'), cullAtomic);
    expect(transparentGatherSource).toMatch(/fn gather_main\s*\(/);
    expect(transparentSortSource).toMatch(/fn scatter_main\s*\(/);
    expect(cullAtomic).not.toMatch(/\bsubgroupElect\b/);
  });
});
