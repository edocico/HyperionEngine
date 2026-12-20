import type { CanvasNode, RgbaColor } from '../crdt/document';

export interface SvgExportOptions {
  width?: number;
  height?: number;
  padding?: number;
  background?: RgbaColor | string | null;
  includeGrid?: boolean;
  gridStep?: number;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colorToCss(c: RgbaColor): string {
  const r = Math.round(Math.max(0, Math.min(1, c[0])) * 255);
  const g = Math.round(Math.max(0, Math.min(1, c[1])) * 255);
  const b = Math.round(Math.max(0, Math.min(1, c[2])) * 255);
  return `rgb(${r},${g},${b})`;
}

function computeSceneBounds(nodes: readonly CanvasNode[], padding: number): { minX: number; minY: number; maxX: number; maxY: number } {
  if (nodes.length === 0) {
    return { minX: -10, minY: -6, maxX: 10, maxY: 6 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const hw = Math.abs(n.width * n.scaleX) * 0.5;
    const hh = Math.abs(n.height * n.scaleY) * 0.5;
    const blur = n.shadow?.blur ?? 0;
    minX = Math.min(minX, n.x - hw - blur);
    minY = Math.min(minY, n.y - hh - blur);
    maxX = Math.max(maxX, n.x + hw + blur);
    maxY = Math.max(maxY, n.y + hh + blur);
  }
  return {
    minX: minX - padding,
    minY: minY - padding,
    maxX: maxX + padding,
    maxY: maxY + padding,
  };
}

function fmt(n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(4)).toString() : '0';
}

export function exportSceneToSvg(nodes: readonly CanvasNode[], options: SvgExportOptions = {}): string {
  const padding = options.padding ?? 1;
  const b = computeSceneBounds(nodes, padding);
  const vw = Math.max(1e-3, b.maxX - b.minX);
  const vh = Math.max(1e-3, b.maxY - b.minY);
  const width = Math.max(1, Math.round(options.width ?? 1280));
  const height = Math.max(1, Math.round(options.height ?? Math.round(width * (vh / vw))));

  // Flip Y so Hyperion +Y up maps naturally to SVG +Y down.
  const viewBox = `${fmt(b.minX)} ${fmt(-b.maxY)} ${fmt(vw)} ${fmt(vh)}`;
  const defs: string[] = [];
  const body: string[] = [];

  if (options.background !== null) {
    const bg = typeof options.background === 'string'
      ? options.background
      : options.background
        ? colorToCss(options.background)
        : '#0b1020';
    body.push(`<rect x="${fmt(b.minX)}" y="${fmt(-b.maxY)}" width="${fmt(vw)}" height="${fmt(vh)}" fill="${escapeXml(bg)}" />`);
  }

  if (options.includeGrid) {
    const step = Math.max(0.25, options.gridStep ?? 1);
    const lines: string[] = [];
    const x0 = Math.floor(b.minX / step) * step;
    const y0 = Math.floor(b.minY / step) * step;
    for (let x = x0; x <= b.maxX; x += step) {
      lines.push(`<line x1="${fmt(x)}" y1="${fmt(-b.maxY)}" x2="${fmt(x)}" y2="${fmt(-b.minY)}" stroke="rgba(160,185,220,0.16)" stroke-width="${fmt(vw * 0.0012)}" />`);
    }
    for (let y = y0; y <= b.maxY; y += step) {
      lines.push(`<line x1="${fmt(b.minX)}" y1="${fmt(-y)}" x2="${fmt(b.maxX)}" y2="${fmt(-y)}" stroke="rgba(160,185,220,0.16)" stroke-width="${fmt(vw * 0.0012)}" />`);
    }
    body.push(`<g data-layer="grid">${lines.join('')}</g>`);
  }

  const sorted = [...nodes].sort((a, c) => a.depth - c.depth);
  let gradIdx = 0;
  let filterIdx = 0;

  for (const n of sorted) {
    const w = Math.abs(n.width * n.scaleX);
    const h = Math.abs(n.height * n.scaleY);
    const sx = n.x;
    const sy = -n.y;
    const rotDeg = (-n.rotation * 180) / Math.PI;
    const transform = Math.abs(rotDeg) > 1e-4 ? ` transform="translate(${fmt(sx)} ${fmt(sy)}) rotate(${fmt(rotDeg)})"` : ` transform="translate(${fmt(sx)} ${fmt(sy)})"`;
    const opAttr = n.opacity < 0.999 ? ` opacity="${fmt(n.opacity)}"` : '';
    const fillAttr = n.fill ? ` fill="${colorToCss(n.fill)}" fill-opacity="${fmt(n.fill[3])}"` : ' fill="none"';
    const strokeAttr = n.stroke
      ? ` stroke="${colorToCss(n.stroke)}" stroke-opacity="${fmt(n.stroke[3])}" stroke-width="${fmt(n.strokeWidth ?? 0.04)}"`
      : '';

    if (n.kind === 'boxShadow' && n.shadow) {
      const fid = `shadow-${++filterIdx}`;
      defs.push(
        `<filter id="${fid}" x="-50%" y="-50%" width="200%" height="200%">` +
        `<feDropShadow dx="${fmt(n.shadow.offsetX ?? 0)}" dy="${fmt(-(n.shadow.offsetY ?? 0))}" stdDeviation="${fmt(n.shadow.blur * 0.5)}" flood-color="${colorToCss(n.shadow.color)}" flood-opacity="${fmt(n.shadow.color[3])}" />` +
        `</filter>`,
      );
      body.push(`<g${transform}${opAttr}><rect x="${fmt(-w * 0.5)}" y="${fmt(-h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(n.radius ?? 0)}" fill="${colorToCss(n.shadow.color)}" fill-opacity="${fmt(n.shadow.color[3])}" filter="url(#${fid})" /></g>`);
    } else if (n.kind === 'gradient' && n.gradient) {
      const gid = `grad-${++gradIdx}`;
      const stops = n.gradient.stops
        .map((s) => `<stop offset="${fmt(s.pos * 100)}%" stop-color="${colorToCss(s.color)}" stop-opacity="${fmt(s.color[3])}" />`)
        .join('');
      if (n.gradient.type === 'radial') {
        defs.push(`<radialGradient id="${gid}" cx="50%" cy="50%" r="50%">${stops}</radialGradient>`);
      } else {
        const ang = n.gradient.angle ?? 0;
        const x1 = 50 - Math.cos(ang) * 50;
        const y1 = 50 + Math.sin(ang) * 50;
        const x2 = 50 + Math.cos(ang) * 50;
        const y2 = 50 - Math.sin(ang) * 50;
        defs.push(`<linearGradient id="${gid}" x1="${fmt(x1)}%" y1="${fmt(y1)}%" x2="${fmt(x2)}%" y2="${fmt(y2)}%">${stops}</linearGradient>`);
      }
      body.push(`<g${transform}${opAttr}><rect x="${fmt(-w * 0.5)}" y="${fmt(-h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(n.radius ?? 0)}" fill="url(#${gid})"${strokeAttr} /></g>`);
    } else if (n.kind === 'roundedRect' || n.kind === 'rect') {
      const rx = n.kind === 'rect' ? 0 : Math.max(0, n.radius ?? 0);
      body.push(`<g${transform}${opAttr}><rect x="${fmt(-w * 0.5)}" y="${fmt(-h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(rx)}"${fillAttr}${strokeAttr} /></g>`);
    } else if (n.kind === 'circle') {
      body.push(`<g${transform}${opAttr}><circle cx="0" cy="0" r="${fmt(w * 0.5)}"${fillAttr}${strokeAttr} /></g>`);
    } else if (n.kind === 'ellipse') {
      body.push(`<g${transform}${opAttr}><ellipse cx="0" cy="0" rx="${fmt(w * 0.5)}" ry="${fmt(h * 0.5)}"${fillAttr}${strokeAttr} /></g>`);
    } else if (n.kind === 'line') {
      const s = n.stroke ?? n.fill ?? [1, 1, 1, 1];
      body.push(`<g${transform}${opAttr}><line x1="${fmt(-w * 0.5)}" y1="0" x2="${fmt(w * 0.5)}" y2="0" stroke="${colorToCss(s)}" stroke-opacity="${fmt(s[3])}" stroke-width="${fmt(n.strokeWidth ?? 0.05)}" stroke-linecap="round" /></g>`);
    } else if ((n.kind === 'polyline' || n.kind === 'polygon') && n.points && n.points.length > 0) {
      const pts = n.points.map(([px, py]) => `${fmt(px)},${fmt(-py)}`).join(' ');
      const tag = n.kind === 'polygon' ? 'polygon' : 'polyline';
      body.push(`<g${transform}${opAttr}><${tag} points="${pts}"${fillAttr}${strokeAttr} /></g>`);
    } else if (n.kind === 'path' && n.svgPath) {
      body.push(`<g${transform}${opAttr}><path d="${escapeXml(n.svgPath)}"${fillAttr}${strokeAttr} /></g>`);
    } else if (n.kind === 'text' && n.text) {
      const fill = n.fill ?? [1, 1, 1, 1];
      const fs = Math.max(0.05, n.fontSize ?? 0.45);
      const fam = escapeXml(n.fontFamily ?? 'Inter, system-ui, sans-serif');
      body.push(`<g${transform}${opAttr}><text x="0" y="${fmt(fs * 0.35)}" text-anchor="middle" font-family="${fam}" font-size="${fmt(fs)}" fill="${colorToCss(fill)}" fill-opacity="${fmt(fill[3])}">${escapeXml(n.text)}</text></g>`);
    }
  }

  const defsBlock = defs.length > 0 ? `<defs>${defs.join('')}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">${defsBlock}${body.join('')}</svg>`;
}
