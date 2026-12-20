import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig } from '../../ts/node_modules/vitest/dist/config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tsSrc = resolve(__dirname, '../../ts/src');

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      'hyperion-engine': resolve(tsSrc, 'index.ts'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
