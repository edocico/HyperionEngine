import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  collectDebugProbeTransferables,
  resolveWorkerAssetUrl,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
} from './render-worker-protocol';
import { RENDER_WORKER_COMMANDS, RENDER_WORKER_EVENTS } from './protocol.generated';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('render-worker-protocol (P8b)', () => {
  it('resolves relative asset URLs against document.baseURI or location.href while keeping absolute/blob/data intact', () => {
    expect(resolveWorkerAssetUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(resolveWorkerAssetUrl('http://localhost:5173/a.png')).toBe('http://localhost:5173/a.png');
    expect(resolveWorkerAssetUrl('blob:https://example.com/123')).toBe('blob:https://example.com/123');
    expect(resolveWorkerAssetUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(resolveWorkerAssetUrl('file:///tmp/sprite.png')).toBe('file:///tmp/sprite.png');

    vi.stubGlobal('document', { baseURI: 'https://game.example.com/sub/index.html' });
    expect(resolveWorkerAssetUrl('assets/hero.png')).toBe('https://game.example.com/sub/assets/hero.png');
    expect(resolveWorkerAssetUrl('/textures/ui.ktx2')).toBe('https://game.example.com/textures/ui.ktx2');

    vi.unstubAllGlobals();
    vi.stubGlobal('location', { href: 'http://localhost:5173/?mode=A' });
    expect(resolveWorkerAssetUrl('./sprites.png')).toBe('http://localhost:5173/sprites.png');
  });

  it('collectDebugProbeTransferables extracts unique ArrayBuffers from probe readbacks', () => {
    const sharedBuf = new Float32Array(16).buffer;
    const gpuRows = new Float32Array(16).buffer;
    const cpuRows = new Float32Array(16).buffer;
    const entityIds = new Uint32Array(1).buffer;
    const transfers = collectDebugProbeTransferables({
      kind: 'transforms',
      result: {
        gpuRows: new Float32Array(gpuRows),
        cpuRows: new Float32Array(cpuRows),
        entityIds: new Uint32Array(entityIds),
        entityCount: 1,
        usedScatter: false,
      },
    });
    expect(transfers).toHaveLength(3);
    expect(transfers).toContain(gpuRows);
    expect(transfers).toContain(cpuRows);
    expect(transfers).toContain(entityIds);

    const pxTransfers = collectDebugProbeTransferables({
      kind: 'pixels',
      result: {
        values: [[1, 0, 0, 1]],
        uv: [[0.5, 0.5]],
        targetSize: [100, 100],
        canvasSize: [100, 100],
        viewProjection: new Float32Array(sharedBuf),
      },
    });
    expect(pxTransfers).toEqual([sharedBuf]);
  });

  it('keeps discriminated union message types aligned with protocol.generated.ts', () => {
    const cmd: RenderWorkerInMessage = { type: 'prepare' };
    const pauseCmd: RenderWorkerInMessage = { type: 'set-paused', paused: true };
    const renderModeCmd: RenderWorkerInMessage = { type: 'set-render-mode', mode: 'on-demand' };
    const reqRenderCmd: RenderWorkerInMessage = { type: 'request-render' };
    const shutdownCmd: RenderWorkerInMessage = { type: 'shutdown' };
    const evt: RenderWorkerOutMessage = { type: 'prepared' };
    expect(RENDER_WORKER_COMMANDS).toContain(cmd.type);
    expect(RENDER_WORKER_COMMANDS).toContain(pauseCmd.type);
    expect(RENDER_WORKER_COMMANDS).toContain(renderModeCmd.type);
    expect(RENDER_WORKER_COMMANDS).toContain(reqRenderCmd.type);
    expect(RENDER_WORKER_COMMANDS).toContain(shutdownCmd.type);
    expect(RENDER_WORKER_EVENTS).toContain(evt.type);
    expect(RENDER_WORKER_COMMANDS).toContain('create-dynamic-texture');
    expect(RENDER_WORKER_COMMANDS).toContain('update-texture');
    expect(RENDER_WORKER_COMMANDS).toContain('sync-entity-render-state');
    expect(RENDER_WORKER_COMMANDS).toContain('create-render-target');
    expect(RENDER_WORKER_COMMANDS).toContain('set-viewports');
    expect(RENDER_WORKER_COMMANDS).toContain('set-clear-color');
    expect(RENDER_WORKER_COMMANDS).toContain('set-msaa');
    expect(RENDER_WORKER_COMMANDS).toContain('register-material');
    expect(RENDER_WORKER_COMMANDS).toContain('register-primitive-type');
    expect(RENDER_WORKER_COMMANDS).toContain('add-post-process');
    expect(RENDER_WORKER_COMMANDS).toContain('register-worker-pass');
    expect(RENDER_WORKER_COMMANDS).toContain('create-mesh');
    expect(RENDER_WORKER_COMMANDS).toContain('update-mesh');
    expect(RENDER_WORKER_COMMANDS).toContain('destroy-mesh');
    expect(RENDER_WORKER_COMMANDS).toContain('particle-update');
    expect(RENDER_WORKER_COMMANDS).toContain('particle-burst');
    expect(RENDER_WORKER_COMMANDS).toContain('particle-control');
    expect(RENDER_WORKER_COMMANDS).toContain('gpu-pick');
    expect(RENDER_WORKER_COMMANDS).toContain('rebind-ecs-port');
    expect(RENDER_WORKER_COMMANDS).toContain('recover-device');
    expect(RENDER_WORKER_COMMANDS).not.toContain('set-debug-overlay');
    expect(RENDER_WORKER_COMMANDS).toHaveLength(56);
    expect(RENDER_WORKER_EVENTS).toContain('render-target-result');
    expect(RENDER_WORKER_EVENTS).toContain('gpu-pick-result');
    expect(RENDER_WORKER_EVENTS).toContain('device-recovered');
    expect(RENDER_WORKER_EVENTS).toHaveLength(16);
  });
});
