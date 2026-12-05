// Panel experiment: run Vite's dev transform on a module, no server listening.
import { createServer } from '~/Desktop/Code/HyperionEngine/ts/node_modules/vite/dist/node/index.js';
const [root, ...urls] = process.argv.slice(2);
const server = await createServer({ root, configFile: `${root}/vite.config.ts`, logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false } });
for (const url of urls) {
  try {
    const r = await server.transformRequest(url);
    const imports = [...(r?.code ?? '').matchAll(/import\((?:\/\*.*?\*\/\s*)?["'`]([^"'`]+)["'`]\)/g)].map(m => m[1]);
    console.log(`OK ${url}: dynamic imports ->`, JSON.stringify(imports));
    const glob = (r?.code ?? '').match(/__vite_glob[^\n]*|"\.\.\/wasm[^"]*"\s*:[^\n]*/g);
    if (glob) console.log('   glob map lines:', JSON.stringify(glob.slice(0, 4)));
  } catch (e) {
    console.log(`ERROR ${url}: ${String(e.message).split('\n')[0]}`);
  }
}
await server.close();
