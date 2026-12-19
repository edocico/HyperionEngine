import { describe, it, expect, vi } from 'vitest';
import { packMsdfEffects, TextManager, type GlyphEntityAdapter } from './text-manager';
import type { TextureHandle } from '../types';

function makeMockGlyph(id: number): GlyphEntityAdapter & { isVisible: boolean; destroyed: boolean; extraArgs: [number, number] | null } {
  const g = {
    id,
    isVisible: true,
    destroyed: false,
    extraArgs: null as [number, number] | null,
    position: vi.fn(),
    scale: vi.fn(),
    texture: vi.fn(),
    primitive: vi.fn(),
    primParams0: vi.fn(),
    primParams1: vi.fn(),
    transparent: vi.fn(),
    visible: vi.fn((v: boolean) => { g.isVisible = v; }),
    setExtraParams: vi.fn((z: number, w: number) => { g.extraArgs = [z, w]; }),
    receivesLight: vi.fn(),
    destroy: vi.fn(() => { g.destroyed = true; }),
  };
  return g;
}

describe('TextManager (C5.2)', () => {
  it('pools child glyph entities across updates, packs outline/glow/shadow, supports hitTest/selection, and cleans up', () => {
    let nextId = 100;
    const spawned: ReturnType<typeof makeMockGlyph>[] = [];
    const mgr = new TextManager({
      createDynamicTexture: () => 42 as TextureHandle,
      updateTexture: vi.fn(),
      releaseTexture: vi.fn(),
      spawnGlyphEntity: () => {
        const g = makeMockGlyph(nextId++);
        spawned.push(g);
        return g;
      },
    });

    const layout1 = mgr.setText(1, 'Hello', {
      fontSize: 20,
      outlineColor: [0, 0, 0],
      outlineWidth: 0.1,
      glow: 0.2,
      shadow: 0.15,
    });
    expect(layout1.glyphs).toHaveLength(5);
    expect(spawned).toHaveLength(5);
    expect(spawned[0].extraArgs).toEqual([1, packMsdfEffects(0.1, 0.2, 0.15)]);

    // Shorter update reuses pool and hides surplus glyphs (no destroy churn)
    mgr.setText(1, 'Hi', { fontSize: 20 });
    expect(spawned).toHaveLength(5);
    expect(spawned.filter((g) => g.isVisible)).toHaveLength(2);
    expect(spawned.filter((g) => !g.isVisible)).toHaveLength(3);
    expect(mgr.glyphPoolSize(1)).toBe(5);

    expect(mgr.hitTest(1, 0, 0)).not.toBeNull();
    expect(mgr.getSelectionRects(1, 0, 2)).toHaveLength(1);

    mgr.destroyText(1);
    expect(spawned.every((g) => g.destroyed)).toBe(true);
    expect(mgr.glyphPoolSize(1)).toBe(0);
    mgr.destroyAll();
  });
});
