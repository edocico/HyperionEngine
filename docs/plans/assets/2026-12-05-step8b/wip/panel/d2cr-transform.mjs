// Usage: node d2cr-transform.mjs <ts-root> <url> [<url> ...]
// Runs Vite's dev (non-SSR, client) transform on each URL, as a browser request would,
// and prints OK or the error. No browser, no listening server (middlewareMode).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const [root, ...urls] = process.argv.slice(2);
const require = createRequire(join(root, 'package.json'));
const vitePath = require.resolve('vite');
const { createServer } = await import(pathToFileURL(vitePath).href);
const server = await createServer({
  root,
  configFile: join(root, 'vite.config.ts'),
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});
for (const url of urls) {
  try {
    const r = await server.transformRequest(url);
    const imports = [...(r?.code ?? '').matchAll(/import\((['"`])([^'"`]+)\1\)/g)].map((m) => m[2]);
    console.log(`OK   ${url}  dynamic imports after transform: ${JSON.stringify(imports)}`);
  } catch (e) {
    console.log(`FAIL ${url}  ${String(e?.message ?? e).split('\n')[0]}`);
  }
}
await server.close();
