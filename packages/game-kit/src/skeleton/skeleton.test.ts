import { describe, expect, it, vi } from 'vitest';
import {
  Skeleton,
  SkeletonPose,
  solveTwoBoneIK,
  SkeletonAnimator,
  BoneAttachment,
  SkinnedMesh2D,
  createRibbonSkinnedMesh,
} from './index';

describe('Skeleton, SkeletonPose & 2-bone IK', () => {
  it('computes exact hierarchical FK world transforms and validates parent ordering', () => {
    expect(() => new Skeleton([
      { name: 'bad', parent: 1, length: 1, x: 0, y: 0, rotation: 0 },
      { name: 'root', parent: -1, length: 1, x: 0, y: 0, rotation: 0 },
    ])).toThrow(/topological/i);

    const skel = new Skeleton([
      { name: 'root', parent: -1, length: 2, x: 1, y: 3, rotation: Math.PI / 2 },
      { name: 'child', parent: 0, length: 3, x: 2, y: 0, rotation: -Math.PI / 2 },
    ]);
    const pose = new SkeletonPose(skel);
    pose.updateWorldTransforms();

    // root rotated +90 deg at (1, 3): child at local (2, 0) lands at world (1, 5) with rotation 0
    const childPos = pose.getWorldPosition(1);
    expect(childPos[0]).toBeCloseTo(1, 5);
    expect(childPos[1]).toBeCloseTo(5, 5);
    expect(pose.getWorldRotation(1)).toBeCloseTo(0, 5);
  });

  it('solves 2-bone analytic IK accurately within reach, clamps beyond reach, respects bendDirection and mix', () => {
    const skel = new Skeleton([
      { name: 'upper', parent: -1, length: 2, x: 0, y: 0, rotation: 0 },
      { name: 'lower', parent: 0, length: 2, x: 2, y: 0, rotation: 0 },
    ]);
    const pose = new SkeletonPose(skel);
    pose.updateWorldTransforms();

    // Reachable target at (2, 2)
    solveTwoBoneIK(pose, 0, 1, 2, 2, 1, 1);
    const tipPos = (p: SkeletonPose): [number, number] => {
      const lp = p.getWorldPosition(1);
      const lr = p.getWorldRotation(1);
      return [lp[0] + Math.cos(lr) * 2, lp[1] + Math.sin(lr) * 2];
    };
    const [tx, ty] = tipPos(pose);
    expect(Math.hypot(tx - 2, ty - 2)).toBeLessThan(1e-4);

    // Opposite bend flips elbow side
    const elbowPosA = pose.getWorldPosition(1);
    pose.resetToBindPose();
    pose.updateWorldTransforms();
    solveTwoBoneIK(pose, 0, 1, 2, 2, -1, 1);
    const elbowPosB = pose.getWorldPosition(1);
    expect(elbowPosA[0]).not.toBeCloseTo(elbowPosB[0], 2);
    const [txB, tyB] = tipPos(pose);
    expect(Math.hypot(txB - 2, tyB - 2)).toBeLessThan(1e-4);

    // Out-of-reach target (10, 0) clamps to full extension (4, 0)
    pose.resetToBindPose();
    pose.updateWorldTransforms();
    solveTwoBoneIK(pose, 0, 1, 10, 0, 1, 1);
    const [cx, cy] = tipPos(pose);
    expect(cx).toBeCloseTo(4, 3);
    expect(cy).toBeCloseTo(0, 3);

    // mix=0.5 leaves angle partway between bind (0) and solved target
    pose.resetToBindPose();
    pose.updateWorldTransforms();
    solveTwoBoneIK(pose, 0, 1, 0, 4, 1, 0.5);
    expect(pose.getWorldRotation(0)).toBeCloseTo(Math.PI / 4, 3);
  });
});

describe('SkeletonAnimator', () => {
  it('interpolates shortest-angle rotation across +-180 deg, blends crossfades, and fires clip events', () => {
    const skel = new Skeleton([{ name: 'arm', parent: -1, length: 1, x: 0, y: 0, rotation: 0 }]);
    const pose = new SkeletonPose(skel);
    const anim = new SkeletonAnimator(skel, pose);

    const deg = Math.PI / 180;
    anim.addClip({
      name: 'spin',
      duration: 1.0,
      loop: false,
      tracks: [
        {
          bone: 'arm',
          property: 'rotation',
          keys: [
            { time: 0, value: 170 * deg },
            { time: 1, value: -170 * deg },
          ],
        },
      ],
      events: [{ time: 0.5, name: 'mid' }],
    });
    anim.addClip({
      name: 'rest',
      duration: 1.0,
      loop: true,
      tracks: [
        { bone: 'arm', property: 'rotation', keys: [{ time: 0, value: 0 }] },
      ],
    });

    const fired: string[] = [];
    anim.onEvent((ev) => fired.push(ev));
    anim.play('spin');
    anim.update(0.5);
    expect(fired).toEqual(['mid']);
    // Shortest arc from +170 to -170 passes through +180 (PI), NOT 0!
    expect(Math.abs(pose.getWorldRotation(0))).toBeGreaterThan(3.0);

    // Crossfade to 'rest' (0 rad) over 0.4s: at t=0.2s angle should be ~PI/2
    anim.play('rest', { fadeDuration: 0.4 });
    anim.update(0.2);
    expect(Math.abs(pose.getWorldRotation(0))).toBeCloseTo(Math.PI / 2, 1);
  });
});

describe('BoneAttachment & SkinnedMesh2D', () => {
  it('syncs BoneAttachment entity position and rotation with local offset', () => {
    const skel = new Skeleton([{ name: 'hand', parent: -1, length: 1, x: 2, y: 3, rotation: Math.PI / 2 }]);
    const pose = new SkeletonPose(skel);
    pose.updateWorldTransforms();

    const ent = { position: vi.fn(), rotation: vi.fn() };
    const attach = new BoneAttachment(pose, 'hand', ent, { offsetX: 1, offsetY: 0, offsetRotation: 0.25 });
    attach.sync();
    expect(ent.position).toHaveBeenCalledWith(expect.closeTo(2, 4), expect.closeTo(4, 4));
    expect(ent.rotation).toHaveBeenCalledWith(expect.closeTo(Math.PI / 2 + 0.25, 4));
  });

  it('performs linear blend skinning (identity, 90deg single bone, 50/50 dual bone) and flips UV v = 1 - imgV', () => {
    const skel = new Skeleton([
      { name: 'b0', parent: -1, length: 2, x: 0, y: 0, rotation: 0 },
      { name: 'b1', parent: 0, length: 2, x: 2, y: 0, rotation: 0 },
    ]);
    const pose = new SkeletonPose(skel);

    let lastVerts = new Float32Array(0);
    const mockEnt = {
      mesh2D: vi.fn().mockReturnThis(),
      texture: vi.fn().mockReturnThis(),
      boundingRadius: vi.fn().mockReturnThis(),
      transparent: vi.fn().mockReturnThis(),
      position: vi.fn().mockReturnThis(),
      depth: vi.fn().mockReturnThis(),
      destroy: vi.fn(),
    };
    const mockEngine = {
      createMesh: vi.fn((d) => { lastVerts = new Float32Array(d.vertices); return 5; }),
      updateMesh: vi.fn((_h, d) => { lastVerts = new Float32Array(d.vertices); return true; }),
      destroyMesh: vi.fn().mockReturnValue(true),
      spawn: vi.fn().mockReturnValue(mockEnt),
    };

    const skinned = new SkinnedMesh2D(mockEngine as never, skel, pose, 1 as never, {
      vertices: [
        { x: 1, y: 0, u: 0, v: 0, weights: [{ bone: 0, weight: 1 }] },
        { x: 2, y: 0, u: 0.5, v: 0.5, weights: [{ bone: 0, weight: 0.5 }, { bone: 1, weight: 0.5 }] },
        { x: 4, y: 0, u: 1, v: 1, weights: [{ bone: 1, weight: 1 }] },
      ],
      indices: new Uint16Array([0, 1, 2]),
    });

    // Bind pose identity
    expect(lastVerts[0]).toBeCloseTo(1, 5);
    expect(lastVerts[1]).toBeCloseTo(0, 5);
    // Mesh2D flipped V: vertex 0 imgV=0 -> 1, vertex 2 imgV=1 -> 0
    expect(lastVerts[3]).toBeCloseTo(1, 5);
    expect(lastVerts[2 * 8 + 3]).toBeCloseTo(0, 5);
    expect(mockEnt.boundingRadius).toHaveBeenCalled();

    // Rotate bone 0 by +90 deg -> vertex 0 (1,0) moves to (0,1)
    pose.setLocalRotation(0, Math.PI / 2);
    pose.updateWorldTransforms();
    skinned.update();
    expect(lastVerts[0]).toBeCloseTo(0, 4);
    expect(lastVerts[1]).toBeCloseTo(1, 4);
    expect(mockEngine.updateMesh).toHaveBeenCalled();

    // Ribbon helper builds multi-segment cloak mesh cleanly
    const ribbon = createRibbonSkinnedMesh({
      boneCount: 3,
      segmentLength: 1,
      widthStart: 1,
      widthEnd: 0.5,
      uvRect: [0, 0, 1, 1],
    });
    expect(ribbon.vertices.length).toBe(6);
    expect(ribbon.indices.length).toBe(12);

    skinned.destroy();
    expect(mockEngine.destroyMesh).toHaveBeenCalledWith(5);
    expect(mockEnt.destroy).toHaveBeenCalledTimes(1);
  });
});
