import { Hyperion } from './hyperion';
import type { HyperionConfig } from './types';
import { harnessMode } from './demo/preferred-mode';
import { isBenchMode } from './demo/bench-flag';
import { physicsFlag, formatOverlayError } from './demo/physics-flag';
import { ReportBuilder } from './demo/report';
import { createTestReporter } from './demo/types';
import { SectionSwitcher } from './demo/section-switcher';
import type { DemoSection, TestReporter, SectionStatus } from './demo/types';

// ---------------------------------------------------------------------------
// Tab definitions — order matches display order
// ---------------------------------------------------------------------------
interface TabDef {
  key: string;
  label: string;
}

const TABS: TabDef[] = [
  { key: 'primitives',    label: 'Primitives' },
  { key: 'scene-graph',   label: 'Scene Graph' },
  { key: 'input',         label: 'Input' },
  { key: 'audio',         label: 'Audio' },
  { key: 'particles',     label: 'Particles' },
  { key: 'rendering-fx',  label: 'Rendering FX' },
  { key: 'lighting',      label: 'Lighting' },
  { key: 'debug-tools',   label: 'Debug Tools' },
  { key: 'lifecycle',     label: 'Lifecycle' },
  { key: 'twin-2d',       label: '2D Twins' },
];

// ---------------------------------------------------------------------------
// Dynamic section imports — lazy loaded on tab switch
// ---------------------------------------------------------------------------
const SECTION_LOADERS: Record<string, () => Promise<{ default: DemoSection }>> = {
  primitives:     () => import('./demo/primitives'),
  'scene-graph':  () => import('./demo/scene-graph'),
  input:          () => import('./demo/input'),
  audio:          () => import('./demo/audio'),
  particles:      () => import('./demo/particles'),
  'rendering-fx': () => import('./demo/rendering-fx'),
  lighting:       () => import('./demo/lighting'),
  'debug-tools':  () => import('./demo/debug-tools'),
  lifecycle:      () => import('./demo/lifecycle'),
  'twin-2d':      () => import('./demo/twin-2d'),
  physics:        () => import('./demo/physics'),
};

// ---------------------------------------------------------------------------
// Status → icon/class mapping
// ---------------------------------------------------------------------------
const STATUS_ICON: Record<string, string> = {
  pass: '\u2713',    // checkmark
  fail: '\u2715',    // x mark
  skip: '\u2298',    // circled dash
  pending: '\u23F3', // hourglass
};

function badgeClassForStatus(status: SectionStatus): string {
  return status; // CSS classes match: pass, fail, partial, not-run
}

export interface HarnessEngineLike {
  stats: { mode: string; fps: number; entityCount: number };
  wasmFeatures: unknown;
  resize: (w: number, h: number) => void;
  addHook: (phase: 'frameEnd', fn: () => void) => void;
  start: () => void;
}

export interface HarnessDeps {
  doc?: Document;
  win?: Window;
  search?: string;
  createEngine?: (config: HyperionConfig) => Promise<HarnessEngineLike | Hyperion>;
  setIntervalFn?: typeof setInterval;
  loadSection?: (key: string) => Promise<{ default: DemoSection }>;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function startHarness(deps: HarnessDeps = {}) {
  const doc = deps.doc ?? document;
  const win = deps.win ?? window;
  const search = deps.search ?? win.location.search;
  const createEngine = deps.createEngine ?? ((cfg: HyperionConfig) => Hyperion.create(cfg));
  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const loadSection = deps.loadSection ?? ((key: string) => SECTION_LOADERS[key]());

  const overlay = doc.getElementById('overlay')!;
  const canvas = doc.getElementById('canvas') as HTMLCanvasElement;
  const tabBar = doc.getElementById('tab-bar')!;
  const checkList = doc.getElementById('check-list')!;
  const checkSummary = doc.getElementById('check-summary')!;

  const physFlag = physicsFlag(search);
  if (physFlag !== null && typeof physFlag === 'object' && 'invalid' in physFlag) {
    overlay.textContent =
      `Invalid ?physics flag '${physFlag.invalid}'. Accepted values: ?physics, ?physics=2d, or omit for core build.`;
    return;
  }

  overlay.textContent = 'Hyperion Engine — initializing...';

  // --- Hyperion init ---
  const preferredMode = harnessMode(search);
  const bench = isBenchMode(search);
  const dev = typeof __DEV__ === 'undefined' || __DEV__;
  if (dev) {
    (win as unknown as { __hyperionDeviceLost?: string[] }).__hyperionDeviceLost = [];
  }
  const onDeviceLost = (reason: string) => {
    console.error('[Hyperion] Device lost callback:', reason);
    if (dev) {
      const w = win as unknown as { __hyperionDeviceLost?: string[] };
      if (!Array.isArray(w.__hyperionDeviceLost)) w.__hyperionDeviceLost = [];
      w.__hyperionDeviceLost.push(reason);
    }
  };
  const maxMissedBeatsOverride = (win as unknown as { __hyperionMaxMissedBeats?: unknown }).__hyperionMaxMissedBeats;
  const maxMissedBeatsOpt =
    typeof maxMissedBeatsOverride === 'number' && Number.isFinite(maxMissedBeatsOverride) && maxMissedBeatsOverride > 0
      ? { maxMissedBeats: maxMissedBeatsOverride }
      : {};
  const createConfig: HyperionConfig = physFlag === '2d'
    ? { canvas, preferredMode, physics: '2d', physicsConfig: { gravity: { x: 0, y: -20 } }, onDeviceLost, ...maxMissedBeatsOpt }
    : { canvas, preferredMode, onDeviceLost, ...maxMissedBeatsOpt };

  let engine: HarnessEngineLike | Hyperion;
  try {
    engine = await createEngine(createConfig);
  } catch (err) {
    const msg = formatOverlayError(err);
    overlay.textContent = msg;
    console.error('[Hyperion] Failed to initialize harness:', err);
    return;
  }

  console.info(
    `[Hyperion] Harness execution mode: ${preferredMode} (override with ?mode=A|B|C|auto) | wasmFeatures: ${JSON.stringify(engine.wasmFeatures)}`,
  );
  // The one handle on the live engine for GPU sessions driven from devtools
  // (`evaluate_script`): loading a texture, spawning lights, toggling passes.
  // Dev builds only.
  if (typeof __DEV__ === 'undefined' || __DEV__) {
    (win as unknown as { __hyperion?: HarnessEngineLike | Hyperion }).__hyperion = engine;
  }

  function resizeCanvas() {
    const dpr = win.devicePixelRatio || 1;
    const width = Math.floor(canvas.clientWidth * dpr);
    const height = Math.floor(canvas.clientHeight * dpr);
    engine.resize(width, height);
  }
  resizeCanvas();
  win.addEventListener('resize', resizeCanvas);

  // --- State ---
  const sectionCache = new Map<string, DemoSection>();
  const reporterCache = new Map<string, TestReporter>();
  const tabElements = new Map<string, HTMLElement>();
  const badgeElements = new Map<string, HTMLElement>();
  let currentKey: string | null = null;
  let setupInFlight = false;

  const activeTabs: TabDef[] = physFlag === '2d' && !bench
    ? [...TABS, { key: 'physics', label: 'Physics' }]
    : TABS;

  // --- Build tab bar (createElement + textContent only, NO innerHTML) ---
  for (const tab of activeTabs) {
    const el = doc.createElement('div');
    el.className = 'tab';

    const badge = doc.createElement('span');
    badge.className = 'tab-badge not-run';
    el.appendChild(badge);

    const label = doc.createElement('span');
    label.textContent = tab.label;
    el.appendChild(label);

    el.addEventListener('click', () => {
      switcher.request(tab.key);
    });

    tabBar.appendChild(el);
    tabElements.set(tab.key, el);
    badgeElements.set(tab.key, badge);
  }

  // Export button (right-aligned via CSS margin-left: auto)
  const exportBtn = doc.createElement('button');
  exportBtn.id = 'export-btn';
  exportBtn.textContent = 'Export Report';
  exportBtn.addEventListener('click', () => {
    const builder = new ReportBuilder(engine.stats.mode, navigator.userAgent);
    for (const [key, reporter] of reporterCache) {
      builder.addSection(key, {
        status: reporter.sectionStatus(),
        checks: reporter.results(),
      });
    }
    builder.download();
  });
  tabBar.appendChild(exportBtn);

  // --- Section switching ---
  // One switch at a time, latest request wins: a teardown must never overtake
  // the setup it undoes (see SectionSwitcher).
  const switcher = new SectionSwitcher(switchSection);

  async function switchSection(key: string) {
    // Teardown current section
    if (currentKey !== null) {
      const cached = sectionCache.get(currentKey);
      if (cached) {
        try { cached.teardown(engine as Hyperion); } catch (e) {
          console.warn(`[teardown:${currentKey}]`, e);
        }
      }
    }

    // Update active tab class
    for (const [k, el] of tabElements) {
      if (k === key) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    }

    currentKey = key;

    // Get or create reporter for this section; reset on re-entry
    let reporter = reporterCache.get(key);
    if (!reporter) {
      reporter = createTestReporter();
      reporterCache.set(key, reporter);
    } else {
      reporter.reset();
    }

    // Load section (lazy, cached after first load)
    let section = sectionCache.get(key);
    if (!section) {
      try {
        const mod = await loadSection(key);
        section = mod.default;
        sectionCache.set(key, section);
      } catch (err) {
        // Section module doesn't exist yet — show error in check panel
        reporter.check('module-load', false,
          `Failed to load section: ${err instanceof Error ? err.message : String(err)}`);
        renderCheckPanel(reporter);
        updateTabBadge(key, reporter.sectionStatus());
        return;
      }
    }

    // Run section setup
    setupInFlight = true;
    renderCheckPanel(reporter);
    try {
      await section.setup(engine as Hyperion, reporter);
    } catch (err) {
      reporter.check('setup', false,
        `Setup error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setupInFlight = false;
    }

    renderCheckPanel(reporter);
    updateTabBadge(key, reporter.sectionStatus());
  }

  // --- Check panel rendering (NO innerHTML — createElement + textContent only) ---
  function renderCheckPanel(reporter: TestReporter) {
    // Clear container safely
    while (checkList.firstChild) checkList.removeChild(checkList.firstChild);
    while (checkSummary.firstChild) checkSummary.removeChild(checkSummary.firstChild);

    const results = setupInFlight
      ? [...reporter.results(), { name: 'setup running', status: 'pending' as const, detail: 'section setup in progress' }]
      : reporter.results();

    for (const result of results) {
      const item = doc.createElement('div');
      item.className = 'check-item';

      const icon = doc.createElement('span');
      icon.className = `check-icon ${result.status}`;
      icon.textContent = STATUS_ICON[result.status] ?? '?';
      item.appendChild(icon);

      const name = doc.createElement('span');
      name.className = 'check-name';
      name.textContent = result.name;
      item.appendChild(name);

      checkList.appendChild(item);

      if (result.detail) {
        const detail = doc.createElement('div');
        detail.className = 'check-detail';
        detail.textContent = result.detail;
        checkList.appendChild(detail);
      }
    }

    // Summary line
    const passed = results.filter(r => r.status === 'pass').length;
    const failed = results.filter(r => r.status === 'fail').length;
    const skipped = results.filter(r => r.status === 'skip').length;
    const total = results.length;

    const summaryText = doc.createElement('span');
    summaryText.textContent = `${passed}/${total} passed`;
    if (skipped > 0) summaryText.textContent += ` \u00B7 ${skipped} skipped`;
    if (failed > 0) summaryText.textContent += ` \u00B7 ${failed} failed`;
    checkSummary.appendChild(summaryText);
  }

  // --- Tab badge update ---
  function updateTabBadge(key: string, status: SectionStatus) {
    const badge = badgeElements.get(key);
    if (!badge) return;
    badge.className = `tab-badge ${badgeClassForStatus(status)}`;
  }

  // --- Periodic refresh for async checks (500ms) ---
  setIntervalFn(() => {
    if (currentKey === null) return;
    const reporter = reporterCache.get(currentKey);
    if (!reporter) return;
    renderCheckPanel(reporter);
    updateTabBadge(currentKey, reporter.sectionStatus());
  }, 500);

  // --- HUD overlay (frameEnd hook) ---
  engine.addHook('frameEnd', () => {
    const s = engine.stats;
    overlay.textContent =
      `Hyperion Engine \u2014 Verification Harness\nMode: ${s.mode} | FPS: ${s.fps} | Entities: ${s.entityCount}`;
  });

  // --- Start engine and auto-select first tab ---
  engine.start();
  // `?bench` opens no section: the world stays empty for the scripts that
  // drive the engine through window.__hyperion (the Phase 5b benchmark and
  // baseline capture, docs/plans/assets/2026-09-27-transparent-sort-*).
  if (bench) {
    console.info('[Hyperion] ?bench: no section opened; window.__hyperion is the engine');
  } else {
    switcher.request('primitives');
  }
}

if (typeof document !== 'undefined') {
  void startHarness();
}
