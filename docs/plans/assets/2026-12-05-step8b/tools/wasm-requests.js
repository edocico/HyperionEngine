() => {
  // docs/plans/assets/2026-12-05-step8b/tools/wasm-requests.js (round step 8b):
  // what this page fetched of the engine's WASM, from its resource timing:
  // every .wasm and every wasm-glue chunk (wasm-glue-core-*.js,
  // wasm-glue-physics-*.js), with path, sizes and start time. Pass this file's
  // whole text as the `function` of chrome-devtools' evaluate_script, with
  // filePath. DOM and performance only: dev and production pages alike.
  // A dedicated worker keeps its own resource timing: in Modes A and B the
  // engine worker fetches the glue and the binary, so this page lists them only
  // in Mode C. The network log (list_network_requests) is the other witness.
  const pick = (e) => {
    const u = new URL(e.name);
    return { path: u.pathname, initiatorType: e.initiatorType, transferSize: e.transferSize, encodedBodySize: e.encodedBodySize, decodedBodySize: e.decodedBodySize, startMs: Math.round(e.startTime) };
  };
  const all = performance.getEntriesByType('resource');
  const wasm = all.filter((e) => new URL(e.name).pathname.endsWith('.wasm')).map(pick);
  const glue = all.filter((e) => /\/wasm-glue-(core|physics)[^/]*\.js$/.test(new URL(e.name).pathname)).map(pick);
  const overlay = document.getElementById('overlay')?.textContent ?? '';
  const meta = window.__harnessMeta ?? {};
  return {
    format: 'hyperion-step8b-wasm-requests/1', head: meta.head ?? null, date: new Date().toISOString(),
    href: location.href, overlayMode: /Mode: ([ABC])\b/.exec(overlay)?.[1] ?? null,
    resources: all.length, wasm, glue,
  };
}
