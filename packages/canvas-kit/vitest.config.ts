import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig } from '../../ts/node_modules/vitest/dist/config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tsSrc = resolve(__dirname, '../../ts/src');

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      'hyperion-engine/physics': resolve(tsSrc, 'subpaths/physics.ts'),
      'hyperion-engine/physics-lite': resolve(tsSrc, 'subpaths/physics-lite.ts'),
      'hyperion-engine/lighting': resolve(tsSrc, 'subpaths/lighting.ts'),
      'hyperion-engine/audio': resolve(tsSrc, 'subpaths/audio.ts'),
      'hyperion-engine/debug': resolve(tsSrc, 'subpaths/debug.ts'),
      'hyperion-engine/replay': resolve(tsSrc, 'subpaths/replay.ts'),
      'hyperion-engine/basis': resolve(tsSrc, 'subpaths/basis.ts'),
      'hyperion-engine': resolve(tsSrc, 'index.ts'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
