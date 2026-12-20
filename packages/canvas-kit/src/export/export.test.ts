import { describe, it, expect } from 'vitest';
import { exportSceneToSvg } from './svg-exporter';
import { exportSceneToPdf } from './pdf-exporter';
import { encodeRgbaToPng, exportSceneToPng, rasterizeSceneToRgba } from './png-exporter';
import type { CanvasNode } from '../crdt/document';

const sampleNodes: CanvasNode[] = [
  {
    id: 'shadow-1',
    kind: 'boxShadow',
    x: -2,
    y: 0,
    width: 4,
    height: 2.5,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: -0.2,
    opacity: 0.45,
    radius: 0.2,
    shadow: { blur: 0.4, color: [0, 0, 0, 0.45] },
  },
  {
    id: 'card-1',
    kind: 'roundedRect',
    x: -2,
    y: 0.2,
    width: 4,
    height: 2.5,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: 0,
    opacity: 1,
    fill: [0.16, 0.2, 0.29, 1],
    stroke: [0.38, 0.65, 1, 1],
    strokeWidth: 0.05,
    radius: 0.22,
  },
  {
    id: 'badge-1',
    kind: 'circle',
    x: 2.5,
    y: 0,
    width: 2,
    height: 2,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: 0.1,
    opacity: 1,
    fill: [0.12, 0.78, 0.58, 1],
  },
  {
    id: 'grad-1',
    kind: 'gradient',
    x: 2.5,
    y: 2.5,
    width: 3,
    height: 1.5,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: 0.05,
    opacity: 1,
    gradient: {
      type: 'linear',
      angle: 0.5,
      stops: [
        { pos: 0, color: [0.95, 0.35, 0.55, 1] },
        { pos: 1, color: [0.25, 0.55, 1, 1] },
      ],
    },
  },
  {
    id: 'label-1',
    kind: 'text',
    x: -2,
    y: 0.2,
    width: 3,
    height: 0.5,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: 0.2,
    opacity: 1,
    fill: [1, 1, 1, 1],
    text: 'Hello <Hyperion & Canvas>',
    fontSize: 0.4,
  },
];

describe('Export PNG / SVG / PDF', () => {
  it('exports valid SVG 1.1 with gradients, filters, rounded rects, circles, and XML-escaped text', () => {
    const svg = exportSceneToSvg(sampleNodes, { width: 640, height: 360 });
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('viewBox=');
    expect(svg).toContain('<linearGradient');
    expect(svg).toContain('<feDropShadow');
    expect(svg).toContain('<rect ');
    expect(svg).toContain('<circle ');
    expect(svg).toContain('Hello &lt;Hyperion &amp; Canvas&gt;');
    expect(svg.trim().endsWith('</svg>')).toBe(true);
  });

  it('exports valid binary PDF 1.4 with header, xref offsets, vector shapes, text, and EOF', () => {
    const pdf = exportSceneToPdf(sampleNodes, { width: 612, height: 396 });
    const text = new TextDecoder('latin1').decode(pdf);
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('/Type /Page');
    expect(text).toContain('/Helvetica');
    expect(text).toContain('xref');
    expect(text).toContain('trailer');
    expect(text).toContain('startxref');
    expect(text.trim().endsWith('%%EOF')).toBe(true);
  });

  it('encodes valid RFC 2083 PNG with signature, IHDR, IDAT, IEND, and rasterized scene pixels', () => {
    const { width, height, rgba } = rasterizeSceneToRgba(sampleNodes, { width: 64, height: 48 });
    expect(width).toBe(64);
    expect(height).toBe(48);
    expect(rgba.byteLength).toBe(64 * 48 * 4);

    const png = exportSceneToPng(sampleNodes, { width: 64, height: 48 });
    expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(dv.getUint32(16)).toBe(64);
    expect(dv.getUint32(20)).toBe(48);
    const ascii = new TextDecoder('latin1').decode(png);
    expect(ascii).toContain('IHDR');
    expect(ascii).toContain('IDAT');
    expect(ascii).toContain('IEND');

    const rawPng = encodeRgbaToPng(2, 2, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));
    expect(rawPng.byteLength).toBeGreaterThan(40);
  });
});
