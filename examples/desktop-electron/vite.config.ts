import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';

export default defineConfig({
  base: './',
  plugins: [hyperionVite()],
});
