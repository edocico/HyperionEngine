import { describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createHeadlessRealEngine,
  destroyTrackedEngines,
} from '../../../../ts/src/real-wasm.fixture';
import {
  parseTiledMap,
  parseLDtkProject,
  mergeSolidRects,
  traceGridContours,
  encodeCompoundBoxes,
  encodePolyline,
  ChunkedTilemap,
  FLIP_H,
  FLIP_V,
  FLIP_D,
} from './index';

describe('parseTiledMap', () => {
  it('parses finite CSV layers, flip flags, group parallax, multi-tileset, animations, and Y-up objects', () => {
    const mapJson = {
      width: 4,
      height: 2,
      tilewidth: 16,
      tileheight: 16,
      infinite: false,
      tilesets: [
        {
          firstgid: 1,
          name: 'terrain',
          tilecount: 4,
          columns: 2,
          tilewidth: 16,
          tileheight: 16,
          imagewidth: 32,
          imageheight: 32,
          tiles: [
            {
              id: 0,
              properties: [{ name: 'solid', type: 'bool', value: true }],
              animation: [
                { tileid: 0, duration: 100 },
                { tileid: 1, duration: 150 },
              ],
            },
          ],
        },
        {
          firstgid: 5,
          name: 'decor',
          tilecount: 4,
          columns: 2,
          tilewidth: 16,
          tileheight: 16,
          imagewidth: 32,
          imageheight: 32,
        },
      ],
      layers: [
        {
          type: 'group',
          name: 'bg_group',
          parallaxx: 0.5,
          parallaxy: 0.25,
          offsetx: 8,
          offsety: 4,
          layers: [
            {
              type: 'tilelayer',
              name: 'ground',
              width: 4,
              height: 2,
              visible: true,
              opacity: 0.8,
              parallaxx: 0.5,
              parallaxy: 1,
              data: [
                1, 2 | FLIP_H, 5 | FLIP_V, 6 | FLIP_D,
                0, 1 | FLIP_H | FLIP_V, 0, 1,
              ],
              properties: [{ name: 'collidable', type: 'bool', value: true }],
            },
          ],
        },
        {
          type: 'objectgroup',
          name: 'entities',
          objects: [
            { id: 10, name: 'spawn', type: 'player', x: 16, y: 16, width: 16, height: 16, properties: [{ name: 'hp', type: 'int', value: 3 }] },
          ],
        },
      ],
    };

    const map = parseTiledMap(mapJson);
    expect(map.width).toBe(4);
    expect(map.height).toBe(2);
    expect(map.tilesets).toHaveLength(2);
    expect(map.tilesets[0].animations.get(0)).toEqual([
      { tileId: 0, durationMs: 100 },
      { tileId: 1, durationMs: 150 },
    ]);

    const ground = map.layers.find((l) => l.name === 'ground')!;
    expect(ground.parallaxX).toBeCloseTo(0.25, 5); // 0.5 * 0.5
    expect(ground.parallaxY).toBeCloseTo(0.25, 5);
    expect(ground.offsetX).toBe(8);
    expect(ground.offsetY).toBe(4);
    expect(ground.opacity).toBeCloseTo(0.8, 5);
    expect(ground.properties.collidable).toBe(true);

    const c0 = ground.cells[0]!;
    expect(c0).toMatchObject({ tilesetIndex: 0, localId: 0, flipH: false, flipV: false, flipD: false });
    const c1 = ground.cells[1]!;
    expect(c1).toMatchObject({ tilesetIndex: 0, localId: 1, flipH: true, flipV: false, flipD: false });
    const c2 = ground.cells[2]!;
    expect(c2).toMatchObject({ tilesetIndex: 1, localId: 0, flipH: false, flipV: true, flipD: false });
    const c3 = ground.cells[3]!;
    expect(c3).toMatchObject({ tilesetIndex: 1, localId: 1, flipH: false, flipV: false, flipD: true });
    expect(ground.cells[4]).toBeNull();
    expect(ground.cells[5]).toMatchObject({ tilesetIndex: 0, localId: 0, flipH: true, flipV: true, flipD: false });

    // Object Y-up conversion: map height = 2 * 16 = 32 px. Object top=16, h=16 => center y_down=24 => y_up=32-24=8
    expect(map.objectLayers[0].objects[0]).toMatchObject({
      id: 10,
      name: 'spawn',
      type: 'player',
      x: 24,
      y: 8,
      width: 16,
      height: 16,
      properties: { hp: 3 },
    });
  });

  it('decodes base64 uncompressed tile layer data', () => {
    const gids = new Uint32Array([1, 2 | FLIP_H, 0, 3]);
    const b64 = Buffer.from(gids.buffer).toString('base64');
    const map = parseTiledMap({
      width: 2,
      height: 2,
      tilewidth: 16,
      tileheight: 16,
      tilesets: [{ firstgid: 1, name: 't', tilecount: 4, columns: 2, tilewidth: 16, tileheight: 16, imagewidth: 32, imageheight: 32 }],
      layers: [{ type: 'tilelayer', name: 'base', width: 2, height: 2, encoding: 'base64', data: b64 }],
    });
    const cells = map.layers[0].cells;
    expect(cells[0]?.localId).toBe(0);
    expect(cells[1]).toMatchObject({ localId: 1, flipH: true });
    expect(cells[2]).toBeNull();
    expect(cells[3]?.localId).toBe(2);
  });

  it('handles infinite maps with chunk arrays', () => {
    const map = parseTiledMap({
      width: 4,
      height: 4,
      tilewidth: 16,
      tileheight: 16,
      infinite: true,
      tilesets: [{ firstgid: 1, name: 't', tilecount: 4, columns: 2, tilewidth: 16, tileheight: 16, imagewidth: 32, imageheight: 32 }],
      layers: [
        {
          type: 'tilelayer',
          name: 'inf',
          width: 4,
          height: 4,
          chunks: [
            { x: 0, y: 0, width: 2, height: 2, data: [1, 0, 0, 2] },
            { x: 2, y: 2, width: 2, height: 2, data: [3, 0, 0, 4] },
          ],
        },
      ],
    });
    expect(map.layers[0].cells[0]?.localId).toBe(0);
    expect(map.layers[0].cells[1 * 4 + 1]?.localId).toBe(1);
    expect(map.layers[0].cells[2 * 4 + 2]?.localId).toBe(2);
    expect(map.layers[0].cells[3 * 4 + 3]?.localId).toBe(3);
  });
});

describe('parseLDtkProject', () => {
  it('parses IntGrid, Tiles, AutoLayer, Entities, flip flags, and parallax', () => {
    const ldtk = {
      defs: {
        tilesets: [
          { uid: 10, identifier: 'Tiles', relPath: 'tiles.png', pxWid: 64, pxHei: 64, tileGridSize: 16, spacing: 0, padding: 0 },
        ],
        layers: [
          { uid: 1, identifier: 'Collisions', parallaxFactorX: 0, parallaxFactorY: 0 },
          { uid: 2, identifier: 'Backdrop', parallaxFactorX: -0.5, parallaxFactorY: 0 },
        ],
      },
      levels: [
        {
          identifier: 'Level_0',
          pxWid: 64,
          pxHei: 32,
          layerInstances: [
            {
              __identifier: 'Entities',
              __type: 'Entities',
              __gridSize: 16,
              __cWid: 4,
              __cHei: 2,
              entityInstances: [
                {
                  __identifier: 'Hero',
                  iid: 'h1',
                  px: [16, 16],
                  width: 16,
                  height: 16,
                  fieldInstances: [{ __identifier: 'speed', __value: 8 }],
                },
              ],
            },
            {
              __identifier: 'Collisions',
              __type: 'IntGrid',
              __gridSize: 16,
              __cWid: 4,
              __cHei: 2,
              __tilesetDefUid: 10,
              intGridCsv: [
                0, 0, 0, 0,
                1, 1, 1, 1,
              ],
              autoLayerTiles: [
                { px: [0, 16], src: [16, 0], f: 1, t: 1 },
                { px: [16, 16], src: [0, 0], f: 3, t: 0 },
              ],
            },
          ],
        },
      ],
    };

    const map = parseLDtkProject(ldtk, { level: 'Level_0' });
    expect(map.width).toBe(4);
    expect(map.height).toBe(2);
    expect(map.tilesets).toHaveLength(1);
    expect(map.solidGrid).toEqual(new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1]));

    const colLayer = map.layers.find((l) => l.name === 'Collisions')!;
    expect(colLayer.cells[4]).toMatchObject({ localId: 1, flipH: true, flipV: false });
    expect(colLayer.cells[5]).toMatchObject({ localId: 0, flipH: true, flipV: true });

    expect(map.objectLayers[0].objects[0]).toMatchObject({
      name: 'Hero',
      x: 16,
      y: 16,
      properties: { speed: 8 },
    });
  });
});

describe('geometry merging, contour tracing & collider encoding', () => {
  it('mergeSolidRects covers every solid cell without overlap and compresses rectangles', () => {
    // 4x3 L-shape + single cell
    const solid = new Uint8Array([
      1, 1, 0, 1,
      1, 1, 0, 0,
      1, 1, 1, 1,
    ]);
    const rects = mergeSolidRects(solid, 4, 3);
    expect(rects.length).toBeLessThan(9); // compressed from 9 tiles

    const covered = new Uint8Array(12);
    for (const r of rects) {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          expect(solid[y * 4 + x]).toBe(1);
          expect(covered[y * 4 + x]).toBe(0);
          covered[y * 4 + x] = 1;
        }
      }
    }
    expect(covered).toEqual(solid);
  });

  it('traceGridContours emits simplified closed loops for islands and holes', () => {
    // 5x5 solid ring with 1x1 hole in center
    const solid = new Uint8Array([
      1, 1, 1, 1, 1,
      1, 0, 0, 0, 1,
      1, 0, 0, 0, 1,
      1, 0, 0, 0, 1,
      1, 1, 1, 1, 1,
    ]);
    const loops = traceGridContours(solid, 5, 5);
    expect(loops).toHaveLength(2); // outer square + inner hole square
    for (const loop of loops) {
      expect(loop).toHaveLength(4); // simplified collinear edges -> 4 corners!
    }
  });

  it('encodes compound box batches (<=64 per buffer, 24B each) and polyline vertices (8B each)', () => {
    const rects = Array.from({ length: 65 }, (_, i) => ({ cx: i, cy: 2, width: 4, height: 2 }));
    const batches = encodeCompoundBoxes(rects);
    expect(batches).toHaveLength(2);
    expect(batches[0].byteLength).toBe(64 * 24);
    expect(batches[1].byteLength).toBe(1 * 24);

    const dv = new DataView(batches[0].buffer, batches[0].byteOffset, batches[0].byteLength);
    expect(dv.getUint8(0)).toBe(1); // SHAPE_BOX
    expect(dv.getFloat32(4, true)).toBeCloseTo(0, 5); // ox
    expect(dv.getFloat32(8, true)).toBeCloseTo(2, 5); // oy
    expect(dv.getFloat32(12, true)).toBeCloseTo(0, 5); // orot
    expect(dv.getFloat32(16, true)).toBeCloseTo(4, 5); // p0 = fullWidth
    expect(dv.getFloat32(20, true)).toBeCloseTo(2, 5); // p1 = fullHeight

    const poly = encodePolyline([[0, 0], [10, 0], [10, 5]]);
    expect(poly.byteLength).toBe(24);
    const pdv = new DataView(poly.buffer);
    expect(pdv.getFloat32(8, true)).toBeCloseTo(10, 5);
    expect(pdv.getFloat32(20, true)).toBeCloseTo(5, 5);
  });
});

describe('ChunkedTilemap', () => {
  function createMockEngine() {
    let nextMesh = 1;
    let nextId = 1;
    const entities: Array<ReturnType<typeof makeEntity>> = [];
    const meshes = new Map<number, { vertices: Float32Array; indices: Uint16Array | Uint32Array }>();

    function makeEntity() {
      const ent = {
        id: nextId++,
        pos: [0, 0] as [number, number],
        vis: true,
        meshHandle: 0,
        radius: 0,
        shadow: false,
        destroyed: false,
        mesh2D: vi.fn((mh: number) => { ent.meshHandle = mh; return ent; }),
        texture: vi.fn(() => ent),
        position: vi.fn((x: number, y: number) => { ent.pos = [x, y]; return ent; }),
        scale: vi.fn(() => ent),
        depth: vi.fn(() => ent),
        boundingRadius: vi.fn((r: number) => { ent.radius = r; return ent; }),
        transparent: vi.fn(() => ent),
        visible: vi.fn((v: boolean) => { ent.vis = v; return ent; }),
        tint: vi.fn(() => ent),
        castsShadow: vi.fn((v: boolean) => { ent.shadow = v; return ent; }),
        occluderLayers: vi.fn(() => ent),
        rigidBody: vi.fn(() => ent),
        collider: vi.fn(() => ent),
        colliderEx: vi.fn(() => ent),
        friction: vi.fn(() => ent),
        restitution: vi.fn(() => ent),
        collisionGroups: vi.fn(() => ent),
        oneWayPlatform: vi.fn(() => ent),
        destroy: vi.fn(() => { ent.destroyed = true; }),
      };
      entities.push(ent);
      return ent;
    }

    return {
      entities,
      meshes,
      createMesh: vi.fn((data) => {
        const h = nextMesh++;
        meshes.set(h, { vertices: new Float32Array(data.vertices), indices: data.indices });
        return h;
      }),
      updateMesh: vi.fn((h, data) => {
        meshes.set(h, { vertices: new Float32Array(data.vertices), indices: data.indices });
        return true;
      }),
      destroyMesh: vi.fn((h) => meshes.delete(h)),
      spawn: vi.fn(() => makeEntity()),
    };
  }

  it('chunks large maps, flips Mesh2D UVs (1 - imgV), sets boundingRadius, culls chunks, applies parallax, updates animations & setTile', () => {
    const engine = createMockEngine();
    const map = parseTiledMap({
      width: 32,
      height: 16,
      tilewidth: 16,
      tileheight: 16,
      tilesets: [
        {
          firstgid: 1,
          name: 'ts',
          tilecount: 4,
          columns: 2,
          tilewidth: 16,
          tileheight: 16,
          imagewidth: 32,
          imageheight: 32,
          tiles: [
            {
              id: 0,
              animation: [
                { tileid: 0, duration: 100 },
                { tileid: 1, duration: 100 },
              ],
            },
          ],
        },
      ],
      layers: [
        {
          type: 'tilelayer',
          name: 'bg',
          width: 32,
          height: 16,
          parallaxx: 0.5,
          parallaxy: 0.5,
          data: (() => {
            const arr = new Array<number>(32 * 16).fill(0);
            arr[0] = 1; // top-left chunk (0,0)
            arr[31] = 2 | FLIP_H; // top-right chunk (1,0)
            return arr;
          })(),
        },
      ],
    });

    const tilemap = new ChunkedTilemap(engine as never, map, new Map([[0, 10 as never]]), {
      chunkSize: 16,
      tileUnitSize: 1,
      uvInsetPx: 0,
    });
    expect(tilemap.chunkCount).toBe(2);

    const leftChunk = engine.entities[0];
    const rightChunk = engine.entities[1];
    expect(leftChunk.radius).toBeGreaterThan(0);

    // Check Mesh2D UV convention: tile 0 in 2x2 sheet -> imgV=[0, 0.5] => top=1-0=1.0, bottom=1-0.5=0.5
    const leftVerts = engine.meshes.get(leftChunk.meshHandle)!.vertices;
    expect(leftVerts[2]).toBeCloseTo(0, 5); // TL u
    expect(leftVerts[3]).toBeCloseTo(1, 5); // TL v (1 - 0)
    expect(leftVerts[3 * 8 + 3]).toBeCloseTo(0.5, 5); // BL v (1 - 0.5)

    // Check camera frustum culling & parallax offset
    tilemap.update(0, { x: 4, y: 8, width: 10, height: 10 });
    expect(leftChunk.vis).toBe(true);
    expect(rightChunk.vis).toBe(false);
    // parallaxX = 0.5 => shift = camX * (1 - 0.5) = 2
    expect(leftChunk.pos[0]).toBeCloseTo(8 + 2, 5);

    // Advance animated tile -> updateMesh called with tileId 1 (u=[0.5, 1])
    tilemap.update(0.11, { x: 4, y: 8, width: 10, height: 10 });
    expect(engine.updateMesh).toHaveBeenCalled();
    const animVerts = engine.meshes.get(leftChunk.meshHandle)!.vertices;
    expect(animVerts[2]).toBeCloseTo(0.5, 5);

    // Runtime setTile dirty rebuild
    const prevUpdates = engine.updateMesh.mock.calls.length;
    tilemap.setTile('bg', 1, 0, { tilesetIndex: 0, localId: 3, flipH: false, flipV: false, flipD: false });
    expect(engine.updateMesh.mock.calls.length).toBe(prevUpdates + 1);

    // Build compound colliders and shadow occluders
    const colliders = tilemap.buildColliders({ mode: 'compound', layers: ['bg'] });
    expect(colliders).toHaveLength(1);
    const occluders = tilemap.buildOccluders({ layers: ['bg'], occluderLayers: 1 });
    expect(occluders.length).toBeGreaterThanOrEqual(1);
    expect(engine.entities[engine.entities.length - 1].shadow).toBe(true);

    tilemap.destroy();
    expect(engine.destroyMesh).toHaveBeenCalledTimes(2);
  });
});

const PHYSICS_WASM_EXISTS = existsSync(resolve(__dirname, '../../../../ts/wasm-physics/hyperion_core.wasm'));

describe.skipIf(!PHYSICS_WASM_EXISTS)('ChunkedTilemap real WASM physics-2d integration', () => {
  it('stops a falling dynamic body on compound and polyline tilemap colliders', async () => {
    for (const mode of ['compound', 'polyline'] as const) {
      const { engine, advance } = await createHeadlessRealEngine({
        mode: 'C',
        physics: '2d',
        physicsConfig: { gravity: { x: 0, y: -25 } },
      });
      try {
        // 6x4 map: bottom row (row 3) is solid floor spanning y in [0, 1], x in [0, 6]
        const map = parseTiledMap({
          width: 6,
          height: 4,
          tilewidth: 16,
          tileheight: 16,
          tilesets: [{ firstgid: 1, name: 't', tilecount: 4, columns: 2, tilewidth: 16, tileheight: 16, imagewidth: 32, imageheight: 32 }],
          layers: [
            {
              type: 'tilelayer',
              name: 'floor',
              width: 6,
              height: 4,
              properties: [{ name: 'collidable', type: 'bool', value: true }],
              data: [
                0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0,
                1, 1, 1, 1, 1, 1,
              ],
            },
          ],
        });

        const tilemap = new ChunkedTilemap(engine as never, map, new Map(), {
          chunkSize: 16,
          tileUnitSize: 1,
        });
        const cols = tilemap.buildColliders({ mode, layers: ['floor'] });
        expect(cols.length).toBeGreaterThanOrEqual(1);

        const body = engine
          .spawn({ mode: '2d' })
          .position(3, 3.0)
          .rigidBody('dynamic')
          .collider('box', { width: 1, height: 1, restitution: 0 });

        for (let i = 0; i < 60; i++) {
          await advance();
        }
        const [, y] = body.position();
        // Floor top is at y=1.0, box half-height is 0.5 => body rests near y=1.5
        expect(y, `mode=${mode} body rested at y=${y}`).toBeGreaterThan(1.3);
        expect(y, `mode=${mode} body fell cleanly to floor from y=3.0`).toBeLessThan(1.7);

        tilemap.destroy();
      } finally {
        destroyTrackedEngines();
      }
    }
  });
});
