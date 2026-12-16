/**
 * Color space conversion and premultiplication helpers (C3.1).
 *
 * Implements the exact IEC 61966-2-1 sRGB <-> Linear transfer functions so
 * user-facing colors (hex, tint, gradient stops, lighting, clear colors)
 * convert to physically linear radiance inside `scene-hdr` / `light-buffer`
 * and encode back to display sRGB on the swapchain.
 */

/** Convert a single sRGB component (supports HDR > 1) to linear radiance. */
export function srgbToLinear(c: number): number {
  if (c <= 0) return 0;
  if (c <= 0.04045) return c / 12.92;
  return Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Convert a single linear radiance component to sRGB. */
export function linearToSrgb(c: number): number {
  if (c <= 0) return 0;
  if (c <= 0.0031308) return c * 12.92;
  return 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Convert an RGB triple from sRGB to linear space. */
export function srgbRgbToLinear(rgb: readonly [number, number, number]): [number, number, number] {
  return [srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])];
}

/** Convert an RGB triple from linear space to sRGB. */
export function linearRgbToSrgb(rgb: readonly [number, number, number]): [number, number, number] {
  return [linearToSrgb(rgb[0]), linearToSrgb(rgb[1]), linearToSrgb(rgb[2])];
}

/** Default background clear color in display sRGB (`#111` ~ 0.067). */
export const SCENE_CLEAR_SRGB = 0.067;

/** Default background clear color in linear `scene-hdr` space (`srgbToLinear(0.067)`). */
export const SCENE_CLEAR_LINEAR = srgbToLinear(SCENE_CLEAR_SRGB);

// Precomputed 256-entry lookup tables for fast, GC-free RGBA8 sRGB premultiplication.
const SRGB_U8_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_U8_TO_LINEAR[i] = srgbToLinear(i / 255);
}

/**
 * Premultiply straight-alpha sRGB RGBA8 pixel bytes in linear light and re-encode
 * to sRGB bytes, eliminating dark fringes around semi-transparent edges.
 */
export function premultiplyRgba8Srgb(src: Uint8Array, dst: Uint8Array = new Uint8Array(src.length)): Uint8Array {
  const len = src.length - (src.length % 4);
  for (let i = 0; i < len; i += 4) {
    const a8 = src[i + 3];
    if (a8 === 255) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = 255;
    } else if (a8 === 0) {
      dst[i] = 0;
      dst[i + 1] = 0;
      dst[i + 2] = 0;
      dst[i + 3] = 0;
    } else {
      const a = a8 / 255;
      dst[i] = Math.min(255, Math.max(0, Math.round(linearToSrgb(SRGB_U8_TO_LINEAR[src[i]] * a) * 255)));
      dst[i + 1] = Math.min(255, Math.max(0, Math.round(linearToSrgb(SRGB_U8_TO_LINEAR[src[i + 1]] * a) * 255)));
      dst[i + 2] = Math.min(255, Math.max(0, Math.round(linearToSrgb(SRGB_U8_TO_LINEAR[src[i + 2]] * a) * 255)));
      dst[i + 3] = a8;
    }
  }
  return dst;
}

/** Premultiply straight-alpha linear RGBA8 pixel bytes. */
export function premultiplyRgba8Linear(src: Uint8Array, dst: Uint8Array = new Uint8Array(src.length)): Uint8Array {
  const len = src.length - (src.length % 4);
  for (let i = 0; i < len; i += 4) {
    const a8 = src[i + 3];
    if (a8 === 255) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = 255;
    } else if (a8 === 0) {
      dst[i] = 0;
      dst[i + 1] = 0;
      dst[i + 2] = 0;
      dst[i + 3] = 0;
    } else {
      const a = a8 / 255;
      dst[i] = Math.round(src[i] * a);
      dst[i + 1] = Math.round(src[i + 1] * a);
      dst[i + 2] = Math.round(src[i + 2] * a);
      dst[i + 3] = a8;
    }
  }
  return dst;
}
