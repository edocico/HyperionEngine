/**
 * TLV (Type-Length-Value) parser for ECS inspector debug data.
 * Decodes the binary format produced by engine.debug_get_components().
 *
 * Wire format per entry: [type: u8][length: u16 LE][data: length bytes]
 */

export const COMPONENT_NAMES: Record<number, string> = {
  1: 'Position',
  2: 'Velocity',
  3: 'Rotation',
  4: 'Scale',
  5: 'ModelMatrix',
  6: 'BoundingRadius',
  7: 'TextureLayerIndex',
  8: 'MeshHandle',
  9: 'RenderPrimitive',
  10: 'Parent',
  11: 'Active',
  12: 'ExternalId',
  13: 'PrimitiveParams',
  14: 'LocalMatrix',
  15: 'Children',
  16: 'Transform2D',
  17: 'Depth',
  18: 'Transparent',
  19: 'OverflowChildren',
  20: 'LightFlags',
  21: 'Hidden',
  22: 'BoundsOverride',
};

export interface ParsedComponent {
  readonly type: number;
  readonly name: string;
  readonly values: Record<string, unknown>;
}

function readVec3(dv: DataView, offset: number): { x: number; y: number; z: number } {
  return {
    x: dv.getFloat32(offset, true),
    y: dv.getFloat32(offset + 4, true),
    z: dv.getFloat32(offset + 8, true),
  };
}

function readQuat(dv: DataView, offset: number): { x: number; y: number; z: number; w: number } {
  return {
    x: dv.getFloat32(offset, true),
    y: dv.getFloat32(offset + 4, true),
    z: dv.getFloat32(offset + 8, true),
    w: dv.getFloat32(offset + 12, true),
  };
}

function decodeValues(type: number, data: DataView, offset: number, len: number): Record<string, unknown> {
  switch (type) {
    case 1: // Position (Vec3: 12 B)
    case 2: // Velocity (Vec3: 12 B)
    case 4: // Scale (Vec3: 12 B)
      return len >= 12 ? readVec3(data, offset) : { raw: len };
    case 3: // Rotation (Quat: 16 B)
      return len >= 16 ? readQuat(data, offset) : { raw: len };
    case 5: // ModelMatrix (16 f32: 64 B)
    case 14: { // LocalMatrix (16 f32: 64 B, legacy)
      if (len < 64) return { raw: len };
      const m: number[] = [];
      for (let i = 0; i < 16; i++) m.push(data.getFloat32(offset + i * 4, true));
      return { matrix: m };
    }
    case 6: // BoundingRadius (f32: 4 B)
      return len >= 4 ? { radius: data.getFloat32(offset, true) } : { raw: len };
    case 7: // TextureLayerIndex (u32: 4 B)
      return len >= 4 ? { value: data.getUint32(offset, true) } : { raw: len };
    case 8: // MeshHandle (u32: 4 B)
      return len >= 4 ? { value: data.getUint32(offset, true) } : { raw: len };
    case 9: // RenderPrimitive (u8: 1 B)
      return len >= 1 ? { value: data.getUint8(offset) } : { raw: len };
    case 10: // Parent (u32: 4 B)
      return len >= 4 ? { parentId: data.getUint32(offset, true) } : { raw: len };
    case 11: // Active (marker, 0 B)
    case 22: // BoundsOverride (marker, 0 B)
      return {};
    case 12: // ExternalId (u32: 4 B)
      return len >= 4 ? { id: data.getUint32(offset, true) } : { raw: len };
    case 13: { // PrimitiveParams (8 f32: 32 B)
      if (len < 32) return { raw: len };
      const params: number[] = [];
      for (let i = 0; i < 8; i++) params.push(data.getFloat32(offset + i * 4, true));
      return { params };
    }
    case 15: { // Children: [count: u8][ids: count × u32 LE]
      if (len === 0) return { count: 0, childIds: [] };
      const count = data.getUint8(offset);
      if (len < 1 + count * 4) return { raw: len };
      const childIds: number[] = [];
      for (let i = 0; i < count; i++) {
        childIds.push(data.getUint32(offset + 1 + i * 4, true));
      }
      return { count, childIds };
    }
    case 16: // Transform2D: [x, y, rot, sx, sy] (5 f32: 20 B)
      if (len < 20) return { raw: len };
      return {
        x: data.getFloat32(offset, true),
        y: data.getFloat32(offset + 4, true),
        rot: data.getFloat32(offset + 8, true),
        sx: data.getFloat32(offset + 12, true),
        sy: data.getFloat32(offset + 16, true),
      };
    case 17: // Depth (f32: 4 B)
      return len >= 4 ? { depth: data.getFloat32(offset, true) } : { raw: len };
    case 18: // Transparent (u8: 1 B)
      return len >= 1 ? { transparent: data.getUint8(offset) !== 0 } : { raw: len };
    case 19: { // OverflowChildren: [count: u32 LE][ids: count × u32 LE]
      if (len < 4) return { raw: len };
      const count = data.getUint32(offset, true);
      if (len < 4 + count * 4) return { raw: len };
      const childIds: number[] = [];
      for (let i = 0; i < count; i++) {
        childIds.push(data.getUint32(offset + 4 + i * 4, true));
      }
      return { count, childIds };
    }
    case 20: // LightFlags (u32: 4 B)
      return len >= 4 ? { bits: data.getUint32(offset, true) } : { raw: len };
    case 21: // Hidden (u8: 1 B)
      return len >= 1 ? { hidden: data.getUint8(offset) !== 0 } : { raw: len };
    default:
      return { raw: len };
  }
}

export function parseTLV(data: Uint8Array): ParsedComponent[] {
  const components: ParsedComponent[] = [];
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let cursor = 0;

  while (cursor + 3 <= data.length) {
    const type = data[cursor];
    const len = dv.getUint16(cursor + 1, true);
    const dataOffset = cursor + 3;

    if (dataOffset + len > data.length) break;

    components.push({
      type,
      name: COMPONENT_NAMES[type] ?? `Unknown(${type})`,
      values: decodeValues(type, dv, dataOffset, len),
    });

    cursor = dataOffset + len;
  }

  return components;
}
