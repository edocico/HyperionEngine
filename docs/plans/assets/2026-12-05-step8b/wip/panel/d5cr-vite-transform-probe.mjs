import { createServer } from 'vite';
const server = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, logLevel: 'silent' });
for (const f of ['zz-literal-probe', 'zz-ignored-probe', 'zz-computed-probe']) {
  try {
    const r = await server.transformRequest(`/src/${f}.ts`);
    console.log(`${f}: OK ->`, (r?.code ?? '').split('\n').find((l) => l.includes('import(')));
  } catch (e) {
    console.log(`${f}: ERROR ->`, String(e.message).split('\n')[0]);
  }
}
await server.close();
