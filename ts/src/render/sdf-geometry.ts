/** Default conservative WebGPU `maxTextureDimension2D` fallback (device.limits minimum guaranteed is 8192). */
export const DEFAULT_MAX_TEXTURE_DIM = 8192;

/**
 * Resolution of the light buffer (`halfResolution`) alongside the padded SDF
 * target dimensions and per-side margin in SDF texels.
 *
 * Keeping the same texel density across both targets preserves 1:1 world-to-texel
 * spacing, while `padX`/`padY` shift viewport UV `[0, 1]` into the interior of
 * `[0, sdfWidth] × [0, sdfHeight]`.
 */
export interface SdfRect {
  readonly bufWidth: number;
  readonly bufHeight: number;
  readonly padX: number;
  readonly padY: number;
  readonly sdfWidth: number;
  readonly sdfHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly clamped: boolean;
}

/** Default resolution scale of `light-buffer` relative to the canvas (`LightingQuality.bufferScale`). */
export const DEFAULT_BUFFER_SCALE = 0.5;

/**
 * Scaled target size (`light-buffer`, and SDF when `sdfOversize === 1.0`):
 * `floor(canvas * bufferScale)`, clamped to `[1, maxTextureDimension2D]`.
 */
export function scaledResolution(
  canvasWidth: number,
  canvasHeight: number,
  bufferScale = DEFAULT_BUFFER_SCALE,
  maxTextureDimension2D = DEFAULT_MAX_TEXTURE_DIM,
): [number, number] {
  const scale = Number.isFinite(bufferScale) && bufferScale > 0 ? Math.min(bufferScale, 1) : DEFAULT_BUFFER_SCALE;
  const limit = Number.isFinite(maxTextureDimension2D) && maxTextureDimension2D > 0
    ? Math.floor(maxTextureDimension2D)
    : DEFAULT_MAX_TEXTURE_DIM;
  return [
    Math.min(limit, Math.max(1, Math.floor(canvasWidth * scale))),
    Math.min(limit, Math.max(1, Math.floor(canvasHeight * scale))),
  ];
}

/**
 * Half-resolution target size (`light-buffer` at default `bufferScale = 0.5`):
 * half the canvas, rounded down, at least 1×1.
 */
export function halfResolution(canvasWidth: number, canvasHeight: number): [number, number] {
  return [Math.max(1, Math.floor(canvasWidth / 2)), Math.max(1, Math.floor(canvasHeight / 2))];
}

/**
 * Compute padded SDF dimensions and margins using Godot's per-axis semantics:
 * `pad = round(buf * (oversize - 1))` on each side (`>= 1` whenever `oversize > 1`),
 * clamped symmetrically to `maxTextureDimension2D`.
 */
export function computeSdfRect(
  canvasWidth: number,
  canvasHeight: number,
  sdfOversize: number,
  maxTextureDimension2D = DEFAULT_MAX_TEXTURE_DIM,
  bufferScale = DEFAULT_BUFFER_SCALE,
): SdfRect {
  const [bufWidth, bufHeight] = scaledResolution(canvasWidth, canvasHeight, bufferScale, maxTextureDimension2D);
  if (!Number.isFinite(sdfOversize) || sdfOversize <= 1) {
    return {
      bufWidth,
      bufHeight,
      padX: 0,
      padY: 0,
      sdfWidth: bufWidth,
      sdfHeight: bufHeight,
      scaleX: 1,
      scaleY: 1,
      clamped: false,
    };
  }
  const limit = Number.isFinite(maxTextureDimension2D) && maxTextureDimension2D > 0
    ? Math.floor(maxTextureDimension2D)
    : DEFAULT_MAX_TEXTURE_DIM;
  const rawPadX = Math.max(1, Math.round(bufWidth * (sdfOversize - 1)));
  const rawPadY = Math.max(1, Math.round(bufHeight * (sdfOversize - 1)));
  const maxPadX = Math.max(0, Math.floor((limit - bufWidth) / 2));
  const maxPadY = Math.max(0, Math.floor((limit - bufHeight) / 2));
  const padX = Math.min(rawPadX, maxPadX);
  const padY = Math.min(rawPadY, maxPadY);
  const sdfWidth = bufWidth + 2 * padX;
  const sdfHeight = bufHeight + 2 * padY;
  return {
    bufWidth,
    bufHeight,
    padX,
    padY,
    sdfWidth,
    sdfHeight,
    scaleX: sdfWidth / bufWidth,
    scaleY: sdfHeight / bufHeight,
    clamped: padX < rawPadX || padY < rawPadY,
  };
}

/**
 * Widen a column-major orthographic view-projection matrix symmetrically around
 * the view centre by dividing clip X (row 0) by `scaleX` and clip Y (row 1) by `scaleY`.
 * Returns a fresh copy (`vp` unchanged when both scales equal 1).
 */
export function widenViewProjection(vp: Float32Array, scaleX: number, scaleY: number): Float32Array {
  const out = new Float32Array(vp);
  if (scaleX === 1 && scaleY === 1) return out;
  const invX = 1 / scaleX;
  const invY = 1 / scaleY;
  out[0] *= invX;
  out[4] *= invX;
  out[8] *= invX;
  out[12] *= invX;
  out[1] *= invY;
  out[5] *= invY;
  out[9] *= invY;
  out[13] *= invY;
  return out;
}
