async () => {
  // docs/plans/assets/2026-12-05-step8b/tools/tab-details.js (round step 8b):
  // the checks of the harness tab that is OPEN, each with its detail, plus the
  // page's metadata and the all-tabs runner's output of this page load
  // (window.__tabsOut, tab-runner.js). Pass this file's whole text as the
  // `function` of chrome-devtools' evaluate_script, with filePath. Dev pages
  // only (window.__hyperion); it imports nothing from ts/src.
  // It never clicks: a click would enter the tab a second time and run its
  // setup again. Run it right after tab-runner.js, whose last tab stays open.
  // window.__detailsTab names the tab it must find open (default 'Physics');
  // another open tab throws. It waits until no check is pending (at most 10 s;
  // the ones still pending are listed in pendingAfterWait).
  const LABEL = window.__detailsTab ?? 'Physics';
  const open = document.querySelector('.tab.active')?.textContent.trim() ?? null;
  if (open !== LABEL) throw new Error(`tab-details: the open tab is ${JSON.stringify(open)}, not ${JSON.stringify(LABEL)}`);
  const read = () => [...document.querySelectorAll('#check-list .check-item')].map((item) => ({
    name: item.querySelector('.check-name')?.textContent ?? null,
    status: [...(item.querySelector('.check-icon')?.classList ?? [])].find((c) => c !== 'check-icon') ?? null,
    detail: item.nextElementSibling?.classList.contains('check-detail') ? item.nextElementSibling.textContent : '',
  }));
  const t0 = performance.now();
  let checks = read();
  while (checks.some((c) => c.status === 'pending') && performance.now() - t0 < 10000) {
    await new Promise((r) => setTimeout(r, 250));
    checks = read();
  }
  // The evidence's metadata, read like the step-8 tab scripts.
  const meta = window.__harnessMeta ?? {};
  let adapter = null;
  try {
    const a = await navigator.gpu?.requestAdapter();
    adapter = a ? { vendor: a.info?.vendor ?? '', architecture: a.info?.architecture ?? '', description: a.info?.description ?? '' } : null;
  } catch { adapter = null; }
  const chrome = (await navigator.userAgentData?.getHighEntropyValues(['fullVersionList']))?.fullVersionList ?? null;
  const canvas = document.getElementById('canvas');
  const engine = window.__hyperion;
  return {
    format: 'hyperion-step8b-harness/1', head: meta.head ?? null, adapterLine: meta.adapterLine ?? null,
    date: new Date().toISOString(), mode: engine?.mode ?? null, search: location.search,
    wasmFeatures: engine?.wasmFeatures ?? null, adapter, chrome,
    canvas: [canvas.width, canvas.height], css: [canvas.clientWidth, canvas.clientHeight], dpr: window.devicePixelRatio,
    tab: LABEL, summary: document.getElementById('check-summary')?.textContent.trim() ?? null,
    checks, pendingAfterWait: checks.filter((c) => c.status === 'pending').map((c) => c.name),
    tabs: window.__tabsOut ?? null,
  };
}
