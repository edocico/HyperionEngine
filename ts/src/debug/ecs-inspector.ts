/**
 * ECS Inspector Plugin 2.0 — HTML overlay panel for inspecting entity components.
 *
 * Toggle: F9 key (configurable — avoids Chrome DevTools F12 collision).
 * Features:
 *   - Virtualized scroll window (handles 100k+ entities with <= 40 row DOM nodes)
 *   - Live numeric `#id` substring filter
 *   - Multi-selection: plain click (single), Ctrl/Meta+click (toggle), Shift+click (range)
 *     (missing event arg preserves legacy additive `selection.select(id)` behavior)
 *   - Real WASM TLV component inspection via `engine.debug.getEntityComponents(id)`
 *     with monotonic stale-response guard and rich `SystemViews` fallback
 *
 * DOM construction uses createElement + textContent (no innerHTML with untrusted content).
 */

import type { HyperionPlugin, PluginCleanup } from '../plugin';
import type { PluginContext } from '../plugin-context';
import type { HookFn } from '../game-loop';
import type { SelectionManager } from '../selection';
import type { SystemViews } from '../system-views';
import type { ParsedComponent } from './tlv-parser';

export interface EcsInspectorOptions {
  toggleKey?: string;
  pollIntervalMs?: number;
  position?: 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';
  mount?: HTMLElement;
  rowHeight?: number;
  overscan?: number;
}

const PANEL_STYLE = `
  position: fixed;
  z-index: 99999;
  width: 340px;
  max-height: 520px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: rgba(24, 24, 32, 0.95);
  color: #e0e0e0;
  font-family: monospace;
  font-size: 12px;
  border-radius: 6px;
  padding: 8px;
  box-shadow: 0 2px 12px rgba(0,0,0,0.5);
  pointer-events: auto;
  user-select: text;
`;

function positionStyle(pos: string): string {
  switch (pos) {
    case 'top-left':     return 'top:12px;left:12px;';
    case 'bottom-right': return 'bottom:12px;right:12px;';
    case 'bottom-left':  return 'bottom:12px;left:12px;';
    default:             return 'top:12px;right:12px;';
  }
}

interface ClickLikeEvent {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

function formatComponentValue(values: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === 'number') {
      parts.push(`${k}=${Number.isInteger(v) ? v : v.toFixed(3)}`);
    } else if (Array.isArray(v)) {
      parts.push(`${k}=[${v.slice(0, 4).map((x) => (typeof x === 'number' ? x.toFixed(2) : String(x))).join(',')}${v.length > 4 ? ',…' : ''}]`);
    } else {
      parts.push(`${k}=${String(v)}`);
    }
  }
  return parts.join(' ');
}

function idsEqual(a: Uint32Array | null, b: Uint32Array): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatSystemViewsDetail(id: number, views: SystemViews | undefined, selectedCount: number): string {
  const selLine = selectedCount > 1 ? ` (selected: ${selectedCount})` : '';
  if (!views) return `Entity #${id}${selLine}\n(no SystemViews)`;
  let idx = -1;
  if (typeof views.slotOf === 'function') {
    const mapped = views.slotOf(id);
    if (mapped >= 0 && mapped < views.entityCount && views.entityIds[mapped] === id) {
      idx = mapped;
    }
  }
  if (idx < 0) {
    for (let i = 0; i < views.entityCount; i++) {
      if (views.entityIds[i] === id) { idx = i; break; }
    }
  }
  if (idx < 0) return `Entity #${id}${selLine}\n(not in current frame)`;

  const tBase = idx * 16;
  const tx = tBase + 14 < views.transforms.length ? views.transforms[tBase + 12] : 0;
  const ty = tBase + 14 < views.transforms.length ? views.transforms[tBase + 13] : 0;
  const tz = tBase + 14 < views.transforms.length ? views.transforms[tBase + 14] : 0;
  const sx = tBase + 5 < views.transforms.length
    ? Math.hypot(views.transforms[tBase], views.transforms[tBase + 1])
    : 1;
  const sy = tBase + 5 < views.transforms.length
    ? Math.hypot(views.transforms[tBase + 4], views.transforms[tBase + 5])
    : 1;
  const r = idx * 4 + 3 < views.bounds.length ? views.bounds[idx * 4 + 3] : 0;
  const meta0 = idx * 2 < views.renderMeta.length ? views.renderMeta[idx * 2] : 0;
  const meta1 = idx * 2 + 1 < views.renderMeta.length ? views.renderMeta[idx * 2 + 1] : 0;
  const texIdx = idx < views.texIndices.length ? views.texIndices[idx] : 0;

  return (
    `Entity #${id}${selLine}\n` +
    `Position: (${tx.toFixed(2)}, ${ty.toFixed(2)}, ${tz.toFixed(2)})\n` +
    `Scale: (${sx.toFixed(2)}, ${sy.toFixed(2)})\n` +
    `Bounds radius: ${r.toFixed(2)}\n` +
    `RenderMeta: [0x${meta0.toString(16)}, 0x${meta1.toString(16)}]\n` +
    `TexIndex: ${texIdx}`
  );
}

export function ecsInspectorPlugin(options?: EcsInspectorOptions): HyperionPlugin {
  const toggleKey = options?.toggleKey ?? 'F9';
  const pollMs = options?.pollIntervalMs ?? 200;
  const position = options?.position ?? 'top-right';
  const mountTarget = options?.mount;
  const rowHeight = Math.max(12, Math.floor(options?.rowHeight ?? 20));
  const overscan = Math.max(0, Math.floor(options?.overscan ?? 4));
  const MAX_RENDERED_ROWS = 40;

  return {
    name: 'ecs-inspector',
    version: '2.0.0',

    install(ctx: PluginContext): PluginCleanup {
      const engine = ctx.engine as {
        input: { onKey(code: string, fn: (code: string) => void): () => void };
        selection: (Pick<SelectionManager, 'select' | 'deselect' | 'isSelected' | 'selectedIds'> & { clear?: () => void }) | null;
        debug?: {
          getEntityComponents?: (entityId: number) => Promise<ParsedComponent[] | null>;
        } | null;
      };

      let panel: HTMLDivElement | null = null;
      let headerEl: HTMLDivElement | null = null;
      let searchInputEl: HTMLInputElement | null = null;
      let viewportEl: HTMLDivElement | null = null;
      let topSpacerEl: HTMLDivElement | null = null;
      let rowsContainerEl: HTMLDivElement | null = null;
      let bottomSpacerEl: HTMLDivElement | null = null;
      let detailEl: HTMLDivElement | null = null;

      let visible = false;
      let selectedEntityId: number | null = null;
      let anchorEntityId: number | null = null;
      let filterText = '';
      let lastPollTime = 0;
      let lastEntityIds: Uint32Array | null = null;
      let filteredIds: number[] = [];
      let lastViews: SystemViews | undefined;
      let listDirty = true;
      let selectionVersion = 0;
      let lastRenderedSelectionVersion = -1;
      let detailReqId = 0;
      let lastDetailEntityId: number | null = null;
      let lastRenderedTlvText: string | null = null;
      let unsubSelection: (() => void) | undefined;

      function currentSelectedCount(): number {
        if (!engine.selection) return 0;
        let count = 0;
        for (const _ of engine.selection.selectedIds) count++;
        return count;
      }

      function clearSelection(): void {
        const sel = engine.selection;
        if (!sel) return;
        if (typeof sel.clear === 'function') {
          sel.clear();
        } else {
          for (const id of [...sel.selectedIds]) sel.deselect(id);
        }
      }

      function rebuildFilteredIds(views: SystemViews): void {
        const query = filterText.trim().replace(/^#/, '');
        if (!query) {
          filteredIds = new Array(views.entityCount);
          for (let i = 0; i < views.entityCount; i++) filteredIds[i] = views.entityIds[i];
          return;
        }
        const out: number[] = [];
        for (let i = 0; i < views.entityCount; i++) {
          const id = views.entityIds[i];
          if (String(id).includes(query)) out.push(id);
        }
        filteredIds = out;
      }

      function handleRowClick(id: number, idxInFiltered: number, ev?: ClickLikeEvent): void {
        selectedEntityId = id;
        lastDetailEntityId = null;
        lastRenderedTlvText = null;
        lastPollTime = 0;
        const sel = engine.selection;

        if (!ev) {
          // Legacy click handler without MouseEvent preserves additive select().
          sel?.select(id);
          anchorEntityId = id;
        } else if (ev.ctrlKey || ev.metaKey) {
          if (sel?.isSelected(id)) {
            sel.deselect(id);
          } else {
            sel?.select(id);
            anchorEntityId = id;
          }
        } else if (ev.shiftKey && anchorEntityId !== null && sel) {
          const anchorIdx = filteredIds.indexOf(anchorEntityId);
          if (anchorIdx >= 0) {
            const lo = Math.min(anchorIdx, idxInFiltered);
            const hi = Math.max(anchorIdx, idxInFiltered);
            for (let i = lo; i <= hi; i++) sel.select(filteredIds[i]);
          } else {
            sel.select(id);
          }
        } else {
          clearSelection();
          sel?.select(id);
          anchorEntityId = id;
        }

        selectionVersion += 1;
        listDirty = true;
        renderVisibleSlice();
        updateDetail(lastViews, true);
      }

      function renderVisibleSlice(): void {
        if (!rowsContainerEl || !viewportEl || !topSpacerEl || !bottomSpacerEl || !headerEl) return;
        const total = filteredIds.length;
        const selCount = currentSelectedCount();
        const totalEntities = lastViews?.entityCount ?? total;
        headerEl.textContent = `ECS Inspector (${total === totalEntities ? total : `${total}/${totalEntities}`} entities${selCount > 0 ? `, ${selCount} sel` : ''})`;

        const viewportHeight = viewportEl.clientHeight || 180;
        const scrollTop = Math.max(0, viewportEl.scrollTop || 0);
        const firstVisible = Math.floor(scrollTop / rowHeight);
        const visibleCount = Math.min(MAX_RENDERED_ROWS, Math.ceil(viewportHeight / rowHeight) + overscan * 2);
        const startIdx = Math.max(0, Math.min(total, firstVisible - overscan));
        const endIdx = Math.max(startIdx, Math.min(total, startIdx + visibleCount));

        topSpacerEl.style.height = `${startIdx * rowHeight}px`;
        bottomSpacerEl.style.height = `${Math.max(0, (total - endIdx) * rowHeight)}px`;

        rowsContainerEl.textContent = '';
        for (let i = startIdx; i < endIdx; i++) {
          const id = filteredIds[i];
          const isSelected = engine.selection?.isSelected(id) ?? false;
          const row = document.createElement('div');
          row.style.cssText = `cursor:pointer;padding:2px 4px;border-radius:3px;height:${rowHeight}px;line-height:${rowHeight - 4}px;box-sizing:border-box;${isSelected ? 'background:#335;' : ''}`;
          row.textContent = `Entity #${id}`;
          row.addEventListener('click', (ev?: Event) => {
            handleRowClick(id, i, ev as ClickLikeEvent | undefined);
          });
          rowsContainerEl.appendChild(row);
        }
        lastRenderedSelectionVersion = selectionVersion;
        listDirty = false;
      }

      function createPanel(): HTMLDivElement {
        const el = document.createElement('div');
        el.style.cssText = PANEL_STYLE + positionStyle(position);

        headerEl = document.createElement('div');
        headerEl.style.cssText = 'font-weight:bold;margin-bottom:6px;color:#88ccff;';
        headerEl.textContent = 'ECS Inspector (0 entities)';
        el.appendChild(headerEl);

        searchInputEl = document.createElement('input');
        searchInputEl.type = 'text';
        searchInputEl.placeholder = 'Filter by #id...';
        searchInputEl.style.cssText = 'width:100%;box-sizing:border-box;margin-bottom:6px;padding:3px 6px;background:#16161e;color:#e0e0e0;border:1px solid #444;border-radius:3px;font-family:monospace;font-size:11px;';
        searchInputEl.addEventListener('input', () => {
          filterText = searchInputEl?.value ?? '';
          if (viewportEl) viewportEl.scrollTop = 0;
          if (lastViews) rebuildFilteredIds(lastViews);
          listDirty = true;
          renderVisibleSlice();
        });
        el.appendChild(searchInputEl);

        viewportEl = document.createElement('div');
        viewportEl.style.cssText = 'height:180px;overflow-y:auto;margin-bottom:6px;border-bottom:1px solid #444;padding-bottom:4px;position:relative;';
        viewportEl.addEventListener('scroll', () => {
          renderVisibleSlice();
        });

        topSpacerEl = document.createElement('div');
        topSpacerEl.style.height = '0px';
        viewportEl.appendChild(topSpacerEl);

        rowsContainerEl = document.createElement('div');
        viewportEl.appendChild(rowsContainerEl);

        bottomSpacerEl = document.createElement('div');
        bottomSpacerEl.style.height = '0px';
        viewportEl.appendChild(bottomSpacerEl);

        el.appendChild(viewportEl);

        detailEl = document.createElement('div');
        detailEl.style.cssText = 'white-space:pre-wrap;font-size:11px;color:#ccc;max-height:220px;overflow-y:auto;';
        detailEl.textContent = 'Click an entity to inspect';
        el.appendChild(detailEl);

        return el;
      }

      function updateEntityList(views: SystemViews | undefined): void {
        if (!views || !rowsContainerEl) return;
        lastViews = views;
        const idsChanged = !idsEqual(lastEntityIds, views.entityIds);
        if (idsChanged) {
          lastEntityIds = new Uint32Array(views.entityIds);
          rebuildFilteredIds(views);
          listDirty = true;
        }
        const selChanged = lastRenderedSelectionVersion !== selectionVersion;
        if (listDirty || selChanged) {
          renderVisibleSlice();
        }
      }

      function updateDetail(views: SystemViews | undefined, force = false): void {
        if (!detailEl || selectedEntityId === null) return;

        const now = performance.now();
        if (!force && now - lastPollTime < pollMs) return;
        lastPollTime = now;

        const targetId = selectedEntityId;
        const selCount = currentSelectedCount();

        if (typeof engine.debug?.getEntityComponents === 'function') {
          const reqId = ++detailReqId;
          lastDetailEntityId = targetId;
          void engine.debug.getEntityComponents(targetId).then((comps) => {
            if (reqId !== detailReqId || !detailEl || selectedEntityId !== targetId) return;
            if (comps === null) {
              lastRenderedTlvText = null;
              detailEl.textContent = formatSystemViewsDetail(targetId, lastViews ?? views, currentSelectedCount());
              return;
            }
            if (comps.length === 0) {
              lastRenderedTlvText = `Entity #${targetId}\n(unmapped / no components)`;
              detailEl.textContent = lastRenderedTlvText;
              return;
            }
            const lines = [`Entity #${targetId}${selCount > 1 ? ` (selected: ${selCount})` : ''} [TLV]`];
            for (const c of comps) {
              lines.push(`${c.name}: ${formatComponentValue(c.values)}`);
            }
            lastRenderedTlvText = lines.join('\n');
            detailEl.textContent = lastRenderedTlvText;
          }).catch(() => {
            if (reqId !== detailReqId || !detailEl || selectedEntityId !== targetId) return;
            detailEl.textContent = formatSystemViewsDetail(targetId, lastViews ?? views, currentSelectedCount());
          });
          if (lastDetailEntityId !== targetId || lastRenderedTlvText === null) {
            detailEl.textContent = formatSystemViewsDetail(targetId, views, selCount);
          }
          return;
        }

        detailEl.textContent = formatSystemViewsDetail(targetId, views, selCount);
      }

      // Track external selection mutations if SelectionManager exposes onChange
      const selWithEvents = engine.selection as (typeof engine.selection & {
        onChange?: (cb: () => void) => () => void;
      });
      if (typeof selWithEvents?.onChange === 'function') {
        unsubSelection = selWithEvents.onChange(() => {
          selectionVersion += 1;
          listDirty = true;
        });
      }

      const hook: HookFn = (_dt, views) => {
        if (!visible || !panel) return;
        updateEntityList(views);
        updateDetail(views);
      };

      const unsubKey = engine.input.onKey(toggleKey, () => {
        if (typeof document === 'undefined') return;
        visible = !visible;
        if (visible) {
          if (!panel) {
            panel = createPanel();
            const host = mountTarget ?? document.body;
            host.appendChild(panel);
          }
          panel.style.display = 'flex';
        } else if (panel) {
          panel.style.display = 'none';
        }
      });

      ctx.systems.addPostTick(hook);

      return () => {
        detailReqId += 1;
        ctx.systems.removePostTick(hook);
        unsubKey();
        unsubSelection?.();
        if (panel) {
          if (panel.parentNode && typeof panel.parentNode.removeChild === 'function') {
            panel.parentNode.removeChild(panel);
          } else if (typeof panel.remove === 'function') {
            panel.remove();
          }
        }
        panel = null;
        headerEl = null;
        searchInputEl = null;
        viewportEl = null;
        topSpacerEl = null;
        rowsContainerEl = null;
        bottomSpacerEl = null;
        detailEl = null;
      };
    },
  };
}

// Re-export TLV helpers for consumers who want to parse debug data directly
export { parseTLV, COMPONENT_NAMES } from './tlv-parser';
export type { ParsedComponent } from './tlv-parser';
