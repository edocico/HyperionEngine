/**
 * Shared parameter name registry for RenderPrimitiveType → f32[8] slot mapping.
 *
 * Each render primitive type interprets the 8 per-entity f32 primParams differently.
 * This module provides a canonical mapping from human-readable parameter names
 * (e.g., "rectW", "blur", "width") to their slot index in the f32[8] array.
 *
 * The mappings match the primitive libraries (ts/src/shaders/primitives/*.wgsl) and the
 * Rust PrimitiveParams documentation (crates/hyperion-core/src/components.rs).
 *
 * NOTE: RenderPrimitiveType is re-declared here (not imported from entity-handle.ts)
 * to avoid circular dependency. entity-handle.ts is the authoritative source.
 * The values MUST stay synchronized: Quad=0, Line=1, SDFGlyph=2, BezierPath=3,
 * Gradient=4, BoxShadow=5, Light2D=6.
 */

// Re-declare RenderPrimitiveType here (NOT imported from entity-handle.ts)
// to avoid circular dependency. entity-handle.ts is the authoritative source.
export const enum RenderPrimitiveType {
  Quad = 0,
  Line = 1,
  SDFGlyph = 2,
  BezierPath = 3,
  Gradient = 4,
  BoxShadow = 5,
  Light2D = 6,
}

/**
 * Maps each RenderPrimitiveType to a record of { paramName: slotIndex }.
 *
 * Quad has no schema (all 8 slots unused).
 *
 * Slot indices correspond to positions in the f32[8] primParams array:
 * - Slots 0-3 are sent via SetPrimParams0 ring buffer command
 * - Slots 4-7 are sent via SetPrimParams1 ring buffer command
 */
export const PRIM_PARAMS_SCHEMA: Partial<Record<RenderPrimitiveType, Record<string, number>>> = {
  [RenderPrimitiveType.Quad]: {
    u0: 0, v0: 1, u1: 2, v1: 3,
    tintR: 4, tintG: 5, tintB: 6, tintA: 7,
  },
  [RenderPrimitiveType.Line]: {
    startX: 0, startY: 1, endX: 2, endY: 3,
    width: 4, dashLen: 5, gapLen: 6,
    widthUnit: 7, // 0 local units, 1 screen pixels
  },
  // An MSDF glyph samples its atlas raw: the rect is in texture coordinates
  // (u from the left, v from the image's top row), and msdf_vs mixes it along
  // the glyph's local axes, so atlasV0 is the v at the glyph's bottom edge
  // (local −y) and atlasV1 the v at its top (round step 8 left msdf out of
  // the upright image rule of sampleTierOrWhite).
  [RenderPrimitiveType.SDFGlyph]: {
    atlasU0: 0, atlasV0: 1, atlasU1: 2, atlasV1: 3,
    screenPxRange: 4, colorR: 5, colorG: 6, colorB: 7,
  },
  [RenderPrimitiveType.BezierPath]: {
    p0x: 0, p0y: 1, p1x: 2, p1y: 3,
    p2x: 4, p2y: 5, width: 6,
  },
  [RenderPrimitiveType.Gradient]: {
    type: 0, angle: 1, stop0Pos: 2, stop1Pos: 3,
    stop0Rgb: 4, stop1Rgb: 5, stop0Alpha: 6, stop1Alpha: 7,
  },
  [RenderPrimitiveType.BoxShadow]: {
    rectW: 0, rectH: 1, cornerRadius: 2, blur: 3,
    r: 4, g: 5, b: 6, a: 7,
  },
  // Light2D. `colorR/G/B` are HDR with energy already premultiplied — that
  // premultiplication happens at the API boundary, not here, which is what
  // frees slot 7 for `shadowIntensity`. `range` (slot 3) is the single source
  // of truth for a point, spot or sprite light's culling radius (a sprite
  // light's: range·√2, the half-diagonal of its square of half-side range); on
  // a directional light it is the length of its shadows (global and
  // directional lights are never culled). `shadowIntensity` is ignored on a
  // global light (lit backend). A sprite light ignores `innerCos`, `outerCos`
  // and `falloff`: its cookie, the entity's texture, is its shape.
  [RenderPrimitiveType.Light2D]: {
    colorR: 0, colorG: 1, colorB: 2, range: 3,
    innerCos: 4, outerCos: 5, falloff: 6, shadowIntensity: 7,
  },
};

/**
 * Resolve named parameters into an 8-element float array.
 *
 * Given a primitive type and a record of { paramName: value }, places each
 * value at its schema-defined slot index. Unspecified slots default to 0.
 * Unknown keys (not in the schema) are silently ignored.
 * If the primitive type has no schema (e.g., Quad), returns all zeros.
 *
 * @param primitiveType - The render primitive type to resolve params for.
 * @param named - Named parameter values to place into the f32[8] array.
 * @returns An 8-element number array suitable for setPrimParams0/setPrimParams1.
 */
export function resolvePrimParams(
  primitiveType: RenderPrimitiveType,
  named: Record<string, number>,
): number[] {
  const result = [0, 0, 0, 0, 0, 0, 0, 0];
  const schema = PRIM_PARAMS_SCHEMA[primitiveType];
  if (!schema) return result;
  for (const [key, value] of Object.entries(named)) {
    const index = schema[key];
    if (index !== undefined) result[index] = value;
  }
  return result;
}

/**
 * Encode an `[r, g, b]` color in `[0, 1]` as an exact finite 24-bit integer
 * `(r8 << 16) | (g8 << 8) | b8` (`0..16_777_215`). Every integer up to `2^24`
 * is exact in IEEE-754 `f32` and never produces NaN (unlike raw 32-bit RGBA
 * `bitcast`, whose `0xFF` MSB triggers Rust's `is_finite()` rejection).
 */
export function packRgb24(r: number, g: number, b: number): number {
  const toByte = (v: number): number => {
    const clamped = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
    return Math.round(clamped * 255) & 0xff;
  };
  return (toByte(r) << 16) | (toByte(g) << 8) | toByte(b);
}
