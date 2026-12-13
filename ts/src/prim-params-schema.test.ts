import { describe, it, expect } from 'vitest';
import { PRIM_PARAMS_SCHEMA, resolvePrimParams, RenderPrimitiveType, packRgb24 } from './prim-params-schema';

describe('PRIM_PARAMS_SCHEMA', () => {
  it('maps Line params to float indices', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.Line]).toEqual({
      startX: 0, startY: 1, endX: 2, endY: 3,
      width: 4, dashLen: 5, gapLen: 6, widthUnit: 7,
    });
  });

  it('maps BoxShadow params to float indices', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.BoxShadow]).toEqual({
      rectW: 0, rectH: 1, cornerRadius: 2, blur: 3,
      r: 4, g: 5, b: 6, a: 7,
    });
  });

  it('maps Gradient params to float indices (stop0Rgb/stop1Rgb/alphas)', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.Gradient]).toEqual({
      type: 0, angle: 1, stop0Pos: 2, stop1Pos: 3,
      stop0Rgb: 4, stop1Rgb: 5, stop0Alpha: 6, stop1Alpha: 7,
    });
  });

  it('maps Quad params to uvRect + tintRGBA slots', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.Quad]).toEqual({
      u0: 0, v0: 1, u1: 2, v1: 3,
      tintR: 4, tintG: 5, tintB: 6, tintA: 7,
    });
  });

  it('maps BezierPath params to float indices', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.BezierPath]).toEqual({
      p0x: 0, p0y: 1, p1x: 2, p1y: 3,
      p2x: 4, p2y: 5, width: 6,
    });
  });

  it('maps SDFGlyph params to float indices', () => {
    expect(PRIM_PARAMS_SCHEMA[RenderPrimitiveType.SDFGlyph]).toEqual({
      atlasU0: 0, atlasV0: 1, atlasU1: 2, atlasV1: 3,
      screenPxRange: 4, colorR: 5, colorG: 6, colorB: 7,
    });
  });
});

describe('resolvePrimParams', () => {
  it('returns [8] float array from named keys for BoxShadow', () => {
    const result = resolvePrimParams(RenderPrimitiveType.BoxShadow, {
      rectW: 48, rectH: 16, blur: 8, r: 0, g: 0, b: 0, a: 0.5,
    });
    expect(result).toEqual([48, 16, 0, 8, 0, 0, 0, 0.5]);
  });

  it('fills unspecified slots with 0', () => {
    const result = resolvePrimParams(RenderPrimitiveType.Line, { startX: 10, endX: 50, width: 2 });
    expect(result).toEqual([10, 0, 50, 0, 2, 0, 0, 0]);
  });

  it('resolves named Quad params into f32[8]', () => {
    const result = resolvePrimParams(RenderPrimitiveType.Quad, {
      u0: 0.25, v0: 0.5, u1: 0.75, v1: 1, tintA: 0.5,
    });
    expect(result).toEqual([0.25, 0.5, 0.75, 1, 0, 0, 0, 0.5]);
  });

  it('packRgb24 encodes finite 24-bit integer RGB without IEEE-754 NaN or overflow', () => {
    expect(packRgb24(1, 1, 1)).toBe(0xffffff);
    expect(Number.isFinite(packRgb24(1, 1, 1))).toBe(true);
    expect(packRgb24(0, 1, 0)).toBe(0x00ff00);
    expect(packRgb24(-1, 2, 0.5)).toBe((0 << 16) | (255 << 8) | 128);
  });

  it('ignores unknown keys', () => {
    const result = resolvePrimParams(RenderPrimitiveType.Line, { startX: 1, bogus: 99 });
    expect(result).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });
});
