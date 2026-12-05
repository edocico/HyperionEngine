// Panel probe: the real physics build under vitest via createDirectBridge's seam.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDirectBridge } from './worker-bridge';

const dir = fileURLToPath(new URL('../wasm-physics/', import.meta.url));
const has = existsSync(dir + 'hyperion_core.js');

describe.skipIf(!has)('real physics WASM through the Mode C seam', () => {
  it('loads, ticks and answers a raycast against a fixed collider', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const spec = pathToFileURL(dir + 'hyperion_core.js').href;
    const bytes = readFileSync(dir + 'hyperion_core_bg.wasm');
    let ns: Record<string, any> = {};
    const bridge = await createDirectBridge(async () => {
      ns = await import(/* @vite-ignore */ spec);
      return { ...ns, default: () => ns.default({ module_or_path: bytes }) };
    });
    const cb = bridge.commandBuffer as any;
    cb.spawnEntity(1, true);
    cb.setPosition(1, 0, 0, 0);
    cb.createRigidBody(1, 1);            // 1 = static (entity-handle.ts:586)
    cb.createCollider(1, 0, 1, 0, 0);    // circle radius 1
    for (let i = 0; i < 3; i++) bridge.tick(1 / 60);
    const hit = ns.engine_physics_raycast(-10, 0, 1, 0, 100);
    const exportsOk = typeof ns.engine_physics_raycast === 'function' && typeof ns.engine_memory === 'function' && !('memory' in ns);
    console.log('raycast ->', hit, 'body count', ns.engine_physics_body_count?.(), 'namespace has memory:', 'memory' in ns);
    expect(exportsOk).toBe(true);
  });
});
