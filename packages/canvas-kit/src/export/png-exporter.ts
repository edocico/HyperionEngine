import type { CanvasNode, RgbaColor } from '../crdt/document';

export interface PngExportOptions {
  width?: number;
  height?: number;
  padding?: number;
  background?: RgbaColor;
}

export interface CanvasCaptureEngineLike {
  addHook(phase: 'frameEnd', fn: () => void): void;
  removeHook(phase: 'frameEnd', fn: () => void): void;
  requestRender?(): void;
}

export interface CanvasPngExportOptions extends PngExportOptions {
  engine?: CanvasCaptureEngineLike;
  nodes?: readonly CanvasNode[];
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const outLen = 2 + numBlocks * 5 + raw.length + 4;
  const out = new Uint8Array(outLen);
  let pos = 0;
  out[pos++] = 0x78; // CMF
  out[pos++] = 0x01; // FLG (no compression)

  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const len = Math.min(MAX_BLOCK, raw.length - offset);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(offset, offset + len), pos);
    pos += len;
    offset += len;
  }

  const adler = adler32(raw);
  const dv = new DataView(out.buffer);
  dv.setUint32(pos, adler, false);
  return out;
}

/** Zero-dependency RFC 2083 RGBA PNG encoder (valid signature, IHDR, zlib IDAT, IEND). */
export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (rgba.byteLength < w * h * 4) {
    throw new Error(`Expected at least ${w * h * 4} RGBA bytes, got ${rgba.byteLength}`);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, w, false);
  ihdrView.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = w * 4;
  const raw = new Uint8Array((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const idatData = zlibStore(raw);
  const cIhdr = makeChunk('IHDR', ihdr);
  const cIdat = makeChunk('IDAT', idatData);
  const cIend = makeChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(PNG_SIG.length + cIhdr.length + cIdat.length + cIend.length);
  let p = 0;
  out.set(PNG_SIG, p); p += PNG_SIG.length;
  out.set(cIhdr, p); p += cIhdr.length;
  out.set(cIdat, p); p += cIdat.length;
  out.set(cIend, p);
  return out;
}

function blendPixel(rgba: Uint8Array, idx: number, r: number, g: number, b: number, a: number): void {
  const sa = Math.max(0, Math.min(1, a));
  if (sa <= 0.001) return;
  const da = rgba[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-5) return;
  const sr = Math.max(0, Math.min(1, r));
  const sg = Math.max(0, Math.min(1, g));
  const sb = Math.max(0, Math.min(1, b));
  const dr = rgba[idx] / 255;
  const dg = rgba[idx + 1] / 255;
  const db = rgba[idx + 2] / 255;
  rgba[idx] = Math.round(((sr * sa + dr * da * (1 - sa)) / outA) * 255);
  rgba[idx + 1] = Math.round(((sg * sa + dg * da * (1 - sa)) / outA) * 255);
  rgba[idx + 2] = Math.round(((sb * sa + db * da * (1 - sa)) / outA) * 255);
  rgba[idx + 3] = Math.round(outA * 255);
}

/** Deterministic anti-aliased software rasterizer for Node / headless / fallback PNG export. */
export function rasterizeSceneToRgba(
  nodes: readonly CanvasNode[],
  options: PngExportOptions = {},
): { width: number; height: number; rgba: Uint8Array } {
  const width = Math.max(1, Math.round(options.width ?? 640));
  const height = Math.max(1, Math.round(options.height ?? 360));
  const rgba = new Uint8Array(width * height * 4);
  const bg: RgbaColor = options.background ?? [0.043, 0.063, 0.125, 1];
  const br = Math.round(bg[0] * 255);
  const bgg = Math.round(bg[1] * 255);
  const bb = Math.round(bg[2] * 255);
  const ba = Math.round(bg[3] * 255);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = br; rgba[i + 1] = bgg; rgba[i + 2] = bb; rgba[i + 3] = ba;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  if (nodes.length === 0) {
    minX = -10; minY = -6; maxX = 10; maxY = 6;
  } else {
    const pad = options.padding ?? 1;
    for (const n of nodes) {
      const hw = Math.abs(n.width * n.scaleX) * 0.5;
      const hh = Math.abs(n.height * n.scaleY) * 0.5;
      minX = Math.min(minX, n.x - hw);
      minY = Math.min(minY, n.y - hh);
      maxX = Math.max(maxX, n.x + hw);
      maxY = Math.max(maxY, n.y + hh);
    }
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  }

  const worldW = Math.max(1e-3, maxX - minX);
  const worldH = Math.max(1e-3, maxY - minY);
  const scale = Math.min(width / worldW, height / worldH);
  const cxW = (minX + maxX) * 0.5;
  const cyW = (minY + maxY) * 0.5;
  const aa = 1 / scale;

  const sorted = [...nodes].sort((a, b) => a.depth - b.depth);
  for (const n of sorted) {
    const w = Math.abs(n.width * n.scaleX);
    const h = Math.abs(n.height * n.scaleY);
    const hw = w * 0.5;
    const hh = h * 0.5;
    const cos = Math.cos(-n.rotation);
    const sin = Math.sin(-n.rotation);
    const reach = Math.hypot(hw, hh) + (n.shadow?.blur ?? 0) + aa;
    const px0 = Math.max(0, Math.floor((n.x - reach - cxW) * scale + width * 0.5));
    const px1 = Math.min(width - 1, Math.ceil((n.x + reach - cxW) * scale + width * 0.5));
    const py0 = Math.max(0, Math.floor(height * 0.5 - (n.y + reach - cyW) * scale));
    const py1 = Math.min(height - 1, Math.ceil(height * 0.5 - (n.y - reach - cyW) * scale));

    for (let py = py0; py <= py1; py++) {
      const wy = cyW + (height * 0.5 - (py + 0.5)) / scale;
      for (let px = px0; px <= px1; px++) {
        const wx = cxW + (px + 0.5 - width * 0.5) / scale;
        const dx = wx - n.x;
        const dy = wy - n.y;
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        const idx = (py * width + px) * 4;

        if (n.kind === 'circle' || n.kind === 'ellipse') {
          const rx = Math.max(1e-4, hw);
          const ry = n.kind === 'circle' ? rx : Math.max(1e-4, hh);
          const d = (Math.hypot(lx / rx, ly / ry) - 1) * Math.min(rx, ry);
          const cov = Math.max(0, Math.min(1, 0.5 - d / aa));
          if (cov > 0 && n.fill) {
            blendPixel(rgba, idx, n.fill[0], n.fill[1], n.fill[2], n.fill[3] * n.opacity * cov);
          }
        } else if (n.kind === 'line') {
          const halfT = Math.max(aa, (n.strokeWidth ?? 0.05) * 0.5);
          const distX = Math.max(0, Math.abs(lx) - hw);
          const d = Math.hypot(distX, ly) - halfT;
          const cov = Math.max(0, Math.min(1, 0.5 - d / aa));
          const c = n.stroke ?? n.fill ?? [1, 1, 1, 1];
          if (cov > 0) blendPixel(rgba, idx, c[0], c[1], c[2], c[3] * n.opacity * cov);
        } else if (n.kind === 'boxShadow' && n.shadow) {
          const r = Math.min(n.radius ?? 0, hw, hh);
          const qx = Math.abs(lx) - (hw - r);
          const qy = Math.abs(ly) - (hh - r);
          const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
          const blur = Math.max(aa, n.shadow.blur);
          const cov = Math.max(0, Math.min(1, 1 - Math.max(0, d + blur * 0.3) / blur));
          if (cov > 0) blendPixel(rgba, idx, n.shadow.color[0], n.shadow.color[1], n.shadow.color[2], n.shadow.color[3] * n.opacity * cov);
        } else if (n.kind === 'roundedRect' || n.kind === 'rect' || n.kind === 'gradient') {
          const r = n.kind === 'rect' ? 0 : Math.min(n.radius ?? 0, hw, hh);
          const qx = Math.abs(lx) - (hw - r);
          const qy = Math.abs(ly) - (hh - r);
          const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
          const cov = Math.max(0, Math.min(1, 0.5 - d / aa));
          if (cov <= 0) continue;
          if (n.kind === 'gradient' && n.gradient && n.gradient.stops.length >= 2) {
            const ang = n.gradient.angle ?? 0;
            const u = Math.max(0, Math.min(1, 0.5 + (lx / Math.max(1e-4, w)) * Math.cos(ang) + (ly / Math.max(1e-4, h)) * Math.sin(ang)));
            const a = n.gradient.stops[0].color;
            const b = n.gradient.stops[n.gradient.stops.length - 1].color;
            blendPixel(rgba, idx, a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, (a[3] + (b[3] - a[3]) * u) * n.opacity * cov);
          } else if (n.fill) {
            blendPixel(rgba, idx, n.fill[0], n.fill[1], n.fill[2], n.fill[3] * n.opacity * cov);
          }
          if (n.stroke) {
            const sw = Math.max(aa, n.strokeWidth ?? 0.04);
            const ring = Math.max(0, Math.min(1, 1 - Math.abs(d + sw * 0.5) / (sw * 0.5 + aa * 0.5)));
            if (ring > 0) blendPixel(rgba, idx, n.stroke[0], n.stroke[1], n.stroke[2], n.stroke[3] * n.opacity * ring);
          }
        }
      }
    }
  }

  return { width, height, rgba };
}

export function exportSceneToPng(nodes: readonly CanvasNode[], options: PngExportOptions = {}): Uint8Array {
  const { width, height, rgba } = rasterizeSceneToRgba(nodes, options);
  return encodeRgbaToPng(width, height, rgba);
}

/**
 * Captures the live WebGPU canvas synchronously inside a one-shot `frameEnd` hook
 * (before the swapchain discards its texture). Falls back cleanly to software PNG
 * rasterization when `nodes` are provided and canvas capture is unavailable.
 */
export async function exportCanvasToPng(
  canvas: HTMLCanvasElement | null,
  options: CanvasPngExportOptions = {},
): Promise<Uint8Array> {
  if (canvas && typeof canvas.toBlob === 'function') {
    const capture = (): Promise<Blob | null> => new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), 'image/png');
      } catch {
        resolve(null);
      }
    });

    const blob = await new Promise<Blob | null>((resolve) => {
      if (options.engine) {
        let done = false;
        const onFrameEnd = () => {
          if (done) return;
          done = true;
          options.engine!.removeHook('frameEnd', onFrameEnd);
          void capture().then(resolve);
        };
        options.engine.addHook('frameEnd', onFrameEnd);
        options.engine.requestRender?.();
        // Safety fallback if engine is stopped.
        setTimeout(() => {
          if (done) return;
          done = true;
          options.engine!.removeHook('frameEnd', onFrameEnd);
          void capture().then(resolve);
        }, 120);
      } else {
        void capture().then(resolve);
      }
    });

    if (blob && blob.size > 0) {
      return new Uint8Array(await blob.arrayBuffer());
    }
  }

  return exportSceneToPng(options.nodes ?? [], options);
}
