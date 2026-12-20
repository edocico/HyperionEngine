import {
  Hyperion,
  WebGpuUnavailableError,
  type EntityHandle,
} from 'hyperion-engine';
import { PhysicsAPI } from 'hyperion-engine/physics-lite';
import { LightingAPI } from 'hyperion-engine/lighting';
import { AudioManager } from 'hyperion-engine/audio';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const scoreEl = document.getElementById('score') as HTMLSpanElement;
const banner = document.getElementById('banner') as HTMLDivElement;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

async function main(): Promise<void> {
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
    physics: 'lite',
    physicsConfig: { gravity: { x: 0, y: 0 } },
  });

  // Reference modular subpath classes explicitly for tree-shaking verification
  const _lightingType: LightingAPI = engine.lighting;
  const _audioType: AudioManager = engine.audio;
  const _physicsType: PhysicsAPI = engine.physics;
  void [_lightingType, _audioType];

  engine.lighting.setBackend('lit');
  engine.lighting.setAmbient([0.16, 0.19, 0.28], 1.0);

  engine.input.actions.pushContext('gameplay', 10);
  engine.input.actions.bindAxis2D('gameplay', 'move', {
    left: [{ type: 'key', code: 'KeyA' }, { type: 'key', code: 'ArrowLeft' }],
    right: [{ type: 'key', code: 'KeyD' }, { type: 'key', code: 'ArrowRight' }],
    up: [{ type: 'key', code: 'KeyW' }, { type: 'key', code: 'ArrowUp' }],
    down: [{ type: 'key', code: 'KeyS' }, { type: 'key', code: 'ArrowDown' }],
  });

  const player = engine.spawn()
    .position(0, 0)
    .scale(0.9, 0.9)
    .tint(0.25, 0.85, 1.0, 1.0)
    .rigidBody('kinematic')
    .collider('circle', { radius: 0.45, events: { collision: true } });

  const playerLight = engine.spawn()
    .position(0, 0)
    .light({ type: 'point', color: [0.4, 0.85, 1.0], energy: 1.4, range: 6.5, falloff: 1.5 });

  let score = 0;
  let px = 0;
  let py = 0;

  const orbs: EntityHandle[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (i / 6) * Math.PI * 2;
    const orb = engine.spawn()
      .position(Math.cos(angle) * 4.5, Math.sin(angle) * 3.0)
      .circle(0.35, { fill: [1.0, 0.82, 0.2, 1.0] })
      .rigidBody('static')
      .collider('circle', { radius: 0.35, sensor: true, events: { collision: true } });
    orbs.push(orb);

    _physicsType.onSensorEnter(orb.id, () => {
      score += 10;
      scoreEl.textContent = String(score);
      void engine.audio.init();
      const nextAngle = Math.random() * Math.PI * 2;
      orb.teleport(Math.cos(nextAngle) * 5.0, Math.sin(nextAngle) * 3.5);
    });
  }

  const hazard = engine.spawn()
    .position(-3, 2)
    .roundedRect(1.1, 1.1, { radii: 0.2, fill: [1.0, 0.25, 0.35, 1.0] });

  engine.addHook('preTick', (dt) => {
    const move = engine.input.actions.getAxis2D('move');
    const speed = 6.0;
    px = Math.max(-7.5, Math.min(7.5, px + move.x * speed * dt));
    py = Math.max(-4.5, Math.min(4.5, py + move.y * speed * dt));
    player.position(px, py);
    playerLight.position(px, py);

    const t = performance.now() * 0.001;
    hazard.position(Math.cos(t * 1.3) * 4.0, Math.sin(t * 1.7) * 2.5).rotation(t);
  });

  engine.start();
}

main().catch((err) => {
  if (err instanceof WebGpuUnavailableError) {
    showBanner(`WebGPU is required for this example (${err.reason}): ${err.message}`);
  } else {
    showBanner(`Failed to start Hyperion: ${err instanceof Error ? err.message : String(err)}`);
  }
});
