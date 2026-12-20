import type { CanvasNode, RgbaColor } from '../crdt/document';

export interface PdfExportOptions {
  width?: number;
  height?: number;
  padding?: number;
  background?: RgbaColor | null;
}

const enc = new TextEncoder();
const K_CIRCLE = 0.55228475;

function f(n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(3)).toString() : '0';
}

function escapePdfString(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const cr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  if (cr <= 1e-4) {
    return `${f(x)} ${f(y)} ${f(w)} ${f(h)} re`;
  }
  const c = cr * K_CIRCLE;
  return [
    `${f(x + cr)} ${f(y)} m`,
    `${f(x + w - cr)} ${f(y)} l`,
    `${f(x + w - cr + c)} ${f(y)} ${f(x + w)} ${f(y + cr - c)} ${f(x + w)} ${f(y + cr)} c`,
    `${f(x + w)} ${f(y + h - cr)} l`,
    `${f(x + w)} ${f(y + h - cr + c)} ${f(x + w - cr + c)} ${f(y + h)} ${f(x + w - cr)} ${f(y + h)} c`,
    `${f(x + cr)} ${f(y + h)} l`,
    `${f(x + cr - c)} ${f(y + h)} ${f(x)} ${f(y + h - cr + c)} ${f(x)} ${f(y + h - cr)} c`,
    `${f(x)} ${f(y + cr)} l`,
    `${f(x)} ${f(y + cr - c)} ${f(x + cr - c)} ${f(y)} ${f(x + cr)} ${f(y)} c`,
    'h',
  ].join(' ');
}

function ellipsePath(rx: number, ry: number): string {
  const kx = rx * K_CIRCLE;
  const ky = ry * K_CIRCLE;
  return [
    `${f(rx)} 0 m`,
    `${f(rx)} ${f(ky)} ${f(kx)} ${f(ry)} 0 ${f(ry)} c`,
    `${f(-kx)} ${f(ry)} ${f(-rx)} ${f(ky)} ${f(-rx)} 0 c`,
    `${f(-rx)} ${f(-ky)} ${f(-kx)} ${f(-ry)} 0 ${f(-ry)} c`,
    `${f(kx)} ${f(-ry)} ${f(rx)} ${f(-ky)} ${f(rx)} 0 c`,
    'h',
  ].join(' ');
}

export function exportSceneToPdf(nodes: readonly CanvasNode[], options: PdfExportOptions = {}): Uint8Array {
  const pageW = Math.max(72, options.width ?? 792);
  const pageH = Math.max(72, options.height ?? 612);
  const padding = options.padding ?? 1;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  if (nodes.length === 0) {
    minX = -10; minY = -6; maxX = 10; maxY = 6;
  } else {
    for (const n of nodes) {
      const hw = Math.abs(n.width * n.scaleX) * 0.5;
      const hh = Math.abs(n.height * n.scaleY) * 0.5;
      minX = Math.min(minX, n.x - hw);
      minY = Math.min(minY, n.y - hh);
      maxX = Math.max(maxX, n.x + hw);
      maxY = Math.max(maxY, n.y + hh);
    }
    minX -= padding; minY -= padding; maxX += padding; maxY += padding;
  }

  const worldW = Math.max(1e-3, maxX - minX);
  const worldH = Math.max(1e-3, maxY - minY);
  const scale = Math.min((pageW - 36) / worldW, (pageH - 36) / worldH);
  const offX = pageW * 0.5 - ((minX + maxX) * 0.5) * scale;
  const offY = pageH * 0.5 - ((minY + maxY) * 0.5) * scale;

  const ops: string[] = [];
  if (options.background !== null) {
    const bg: RgbaColor = options.background ?? [0.043, 0.063, 0.125, 1];
    ops.push(`${f(bg[0])} ${f(bg[1])} ${f(bg[2])} rg 0 0 ${f(pageW)} ${f(pageH)} re f`);
  }

  const extGStates: string[] = [];
  const registerAlpha = (a: number): string => {
    const clamped = Math.max(0, Math.min(1, a));
    const idx = extGStates.length + 1;
    const name = `GS${idx}`;
    extGStates.push(`<< /Type /ExtGState /ca ${f(clamped)} /CA ${f(clamped)} >>`);
    return name;
  };

  const sorted = [...nodes].sort((a, b) => a.depth - b.depth);
  for (const n of sorted) {
    const w = Math.abs(n.width * n.scaleX);
    const h = Math.abs(n.height * n.scaleY);
    const cos = Math.cos(n.rotation);
    const sin = Math.sin(n.rotation);
    const cx = offX + n.x * scale;
    const cy = offY + n.y * scale;
    ops.push('q');
    if (n.opacity < 0.999) {
      ops.push(`/${registerAlpha(n.opacity)} gs`);
    }
    ops.push(`${f(cos * scale)} ${f(sin * scale)} ${f(-sin * scale)} ${f(cos * scale)} ${f(cx)} ${f(cy)} cm`);

    const hasFill = Boolean(n.fill);
    const hasStroke = Boolean(n.stroke);
    const paintOp = hasFill && hasStroke ? 'B' : hasFill ? 'f' : hasStroke ? 'S' : 'n';

    if (n.fill) ops.push(`${f(n.fill[0])} ${f(n.fill[1])} ${f(n.fill[2])} rg`);
    if (n.stroke) {
      ops.push(`${f(n.stroke[0])} ${f(n.stroke[1])} ${f(n.stroke[2])} RG ${f(Math.max(0.01, n.strokeWidth ?? 0.04))} w`);
    }

    if (n.kind === 'roundedRect' || n.kind === 'rect') {
      ops.push(`${roundedRectPath(-w * 0.5, -h * 0.5, w, h, n.kind === 'rect' ? 0 : (n.radius ?? 0))} ${paintOp}`);
    } else if (n.kind === 'gradient' && n.gradient) {
      const c0 = n.gradient.stops[0]?.color ?? [0.4, 0.5, 1, 1];
      ops.push(`${f(c0[0])} ${f(c0[1])} ${f(c0[2])} rg ${roundedRectPath(-w * 0.5, -h * 0.5, w, h, n.radius ?? 0)} f`);
    } else if (n.kind === 'circle' || n.kind === 'ellipse') {
      const rx = w * 0.5;
      const ry = n.kind === 'circle' ? rx : h * 0.5;
      ops.push(`${ellipsePath(rx, ry)} ${paintOp}`);
    } else if (n.kind === 'boxShadow' && n.shadow) {
      const sc = n.shadow.color;
      ops.push(`/${registerAlpha(sc[3] * 0.5)} gs ${f(sc[0])} ${f(sc[1])} ${f(sc[2])} rg ${roundedRectPath(-w * 0.5, -h * 0.5, w, h, n.radius ?? 0)} f`);
    } else if (n.kind === 'line') {
      const sc = n.stroke ?? n.fill ?? [1, 1, 1, 1];
      ops.push(`${f(sc[0])} ${f(sc[1])} ${f(sc[2])} RG ${f(Math.max(0.02, n.strokeWidth ?? 0.05))} w ${f(-w * 0.5)} 0 m ${f(w * 0.5)} 0 l S`);
    } else if ((n.kind === 'polyline' || n.kind === 'polygon') && n.points && n.points.length > 1) {
      const segs = n.points.map(([px, py], i) => `${f(px)} ${f(py)} ${i === 0 ? 'm' : 'l'}`);
      if (n.kind === 'polygon') segs.push('h');
      ops.push(`${segs.join(' ')} ${paintOp}`);
    } else if (n.kind === 'text' && n.text) {
      const fc = n.fill ?? [1, 1, 1, 1];
      const fs = Math.max(0.15, n.fontSize ?? 0.45);
      ops.push(`BT /F1 ${f(fs)} Tf ${f(fc[0])} ${f(fc[1])} ${f(fc[2])} rg ${f(-w * 0.45)} ${f(-fs * 0.3)} Td (${escapePdfString(n.text)}) Tj ET`);
    }
    ops.push('Q');
  }

  const content = ops.join('\n');
  const objects: string[] = [];
  const gsRefs = extGStates.map((_, i) => `/GS${i + 1} ${6 + i} 0 R`).join(' ');
  const gsDict = extGStates.length > 0 ? ` /ExtGState << ${gsRefs} >>` : '';

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  objects.push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(pageW)} ${f(pageH)}] /Resources << /Font << /F1 4 0 R >>${gsDict} >> /Contents 5 0 R >>\nendobj\n`);
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push(`5 0 obj\n<< /Length ${enc.encode(content).byteLength} >>\nstream\n${content}\nendstream\nendobj\n`);
  for (let i = 0; i < extGStates.length; i++) {
    objects.push(`${6 + i} 0 obj\n${extGStates[i]}\nendobj\n`);
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(enc.encode(pdf).byteLength);
    pdf += obj;
  }
  const xrefPos = enc.encode(pdf).byteLength;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return enc.encode(pdf);
}
