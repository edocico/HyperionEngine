async () => {
  // docs/plans/assets/2026-12-05-step8b/tools/overlay-read.js (round step 8b,
  // leg 17f): the harness overlay of a page whose create() must be rejected.
  // Pass this file's whole text as the `function` of chrome-devtools'
  // evaluate_script, with filePath, as the FIRST call after the navigation.
  // It reads #overlay every 250 ms until the text names WasmBuildError, or
  // until 12 s after the navigation started (performance.now() counts from
  // there). firstSeenMs is the time of the first read that saw it;
  // seenAtFirstRead says the error was already there when this script started
  // (then firstSeenMs is only an upper bound, the script's own start).
  const startedMs = performance.now();
  let text = document.getElementById('overlay')?.textContent ?? '';
  let reads = 1;
  let firstSeenMs = /WasmBuildError/.test(text) ? Math.round(performance.now()) : null;
  const seenAtFirstRead = firstSeenMs !== null;
  while (firstSeenMs === null && performance.now() < 12000) {
    await new Promise((r) => setTimeout(r, 250));
    text = document.getElementById('overlay')?.textContent ?? '';
    reads += 1;
    if (/WasmBuildError/.test(text)) firstSeenMs = Math.round(performance.now());
  }
  const meta = window.__harnessMeta ?? {};
  return {
    format: 'hyperion-step8b-overlay/1', head: meta.head ?? null, date: new Date().toISOString(), href: location.href,
    startedMs: Math.round(startedMs), reads, sawError: firstSeenMs !== null, firstSeenMs, seenAtFirstRead,
    overlay: text,
    names: { WasmBuildError: text.includes('WasmBuildError'), physics: /physics/i.test(text), load: /\bload\b/.test(text), npmScript: text.includes('build:wasm:physics') },
    modeInOverlay: /Mode: [ABC]\b/.test(text),
    tabs: document.querySelectorAll('.tab').length,
    hasEngine: typeof window.__hyperion !== 'undefined',
  };
}
