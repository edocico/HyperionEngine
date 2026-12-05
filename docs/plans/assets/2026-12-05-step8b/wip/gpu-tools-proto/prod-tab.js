async () => {
  // docs/plans/assets/2026-12-05-step8b/tools/prod-tab.js (round step 8b):
  // one harness tab on a PRODUCTION page (vite preview of ts/dist: __DEV__ is
  // false, so there is no window.__hyperion and no /src module to import).
  // DOM only. Pass this file's whole text as the `function` of chrome-devtools'
  // evaluate_script, with filePath. Before it, an earlier evaluate_script sets
  //   window.__prodTab = { label: 'Physics', checks: 10 }
  // It clicks that tab once (the page opened Primitives at load: the switch
  // waits for that setup to end), then waits until the tab is active and its
  // check list holds exactly `checks` items, none pending, unchanged over four
  // reads 500 ms apart (the panel redraws every 500 ms); at most 120 s, then
  // timedOut true with what the panel holds. The running mode comes from the
  // HUD overlay ('Mode: X | FPS: … | Entities: …').
  const { label = 'Physics', checks: want = 10 } = window.__prodTab ?? {};
  const tab = [...document.querySelectorAll('.tab')].find((t) => t.textContent.trim() === label);
  if (!tab) throw new Error(`prod-tab: no tab ${JSON.stringify(label)} (the tabs: ${[...document.querySelectorAll('.tab')].map((t) => t.textContent.trim()).join(', ')})`);
  const read = () => [...document.querySelectorAll('#check-list .check-item')].map((item) => ({
    name: item.querySelector('.check-name')?.textContent ?? null,
    status: [...(item.querySelector('.check-icon')?.classList ?? [])].find((c) => c !== 'check-icon') ?? null,
    detail: item.nextElementSibling?.classList.contains('check-detail') ? item.nextElementSibling.textContent : '',
  }));
  const t0 = performance.now();
  tab.click();
  let checks = [];
  let stable = 0;
  let last = '';
  let timedOut = true;
  while (performance.now() - t0 < 120000) {
    await new Promise((r) => setTimeout(r, 500));
    checks = read();
    const key = JSON.stringify(checks.map((c) => [c.name, c.status]));
    const settled = document.querySelector('.tab.active') === tab && checks.length === want && !checks.some((c) => c.status === 'pending');
    stable = settled && key === last ? stable + 1 : settled ? 1 : 0;
    last = key;
    if (stable >= 4) { timedOut = false; break; }
  }
  const overlay = document.getElementById('overlay')?.textContent ?? '';
  const meta = window.__harnessMeta ?? {};
  const chrome = (await navigator.userAgentData?.getHighEntropyValues(['fullVersionList']))?.fullVersionList ?? null;
  const canvas = document.getElementById('canvas');
  return {
    format: 'hyperion-step8b-prod-tab/1', head: meta.head ?? null, adapterLine: meta.adapterLine ?? null,
    date: new Date().toISOString(), href: location.href, search: location.search,
    overlayMode: /Mode: ([ABC])\b/.exec(overlay)?.[1] ?? null, overlay, hasDevFacade: '__hyperion' in window,
    chrome, canvas: [canvas.width, canvas.height], css: [canvas.clientWidth, canvas.clientHeight], dpr: window.devicePixelRatio,
    tabsShown: [...document.querySelectorAll('.tab')].map((t) => t.textContent.trim()),
    tab: label, wantChecks: want, settledMs: Math.round(performance.now() - t0), timedOut,
    summary: document.getElementById('check-summary')?.textContent.trim() ?? null, checks,
  };
}
