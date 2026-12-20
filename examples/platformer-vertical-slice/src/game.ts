import {
  Hyperion,
  serializeScene,
  serializeSceneJson,
  parseSceneJson,
  type EntityHandle,
  type TextureHandle,
} from 'hyperion-engine';
import type { SoundHandle } from 'hyperion-engine/audio';
import {
  parseAseprite,
  parseTexturePacker,
  parseBMFont,
  BitmapText,
  clipsFromAtlas,
  SpriteAnimator,
  AnimationStateMachine,
  parseTiledMap,
  parseLDtkProject,
  ChunkedTilemap,
  TweenManager,
  TimerManager,
  CameraController,
  Skeleton,
  SkeletonPose,
  SkeletonAnimator,
  BoneAttachment,
  SkinnedMesh2D,
  createRibbonSkinnedMesh,
  solveTwoBoneIK,
  type TilemapData,
} from '@hyperion/game-kit';
import {
  createTilesetUrl,
  createHeroSheetAndAsepriteJson,
  createItemsSheetAndTexturePackerJson,
  createCapeTextureUrl,
  createBitmapFontAssets,
  createTiledLevel1Json,
  createLDtkLevel2Json,
  createSynthWavUrl,
} from './assets';

const SAVE_KEY = 'hyperion_c13_vertical_slice_save_v1';

interface GemRecord {
  readonly id: string;
  readonly entity: EntityHandle;
  readonly x: number;
  readonly y: number;
  collected: boolean;
}

interface SavedState {
  readonly levelIndex: 1 | 2;
  readonly x: number;
  readonly y: number;
  readonly score: number;
  readonly collectedIds: string[];
  readonly sceneJson: string;
}

export interface VerticalSliceHandle {
  readonly engine: Hyperion;
  getState(): {
    levelIndex: 1 | 2;
    levelFormat: 'tiled' | 'ldtk';
    x: number;
    y: number;
    vx: number;
    vy: number;
    score: number;
    totalGems: number;
    heroState: string;
    grounded: boolean;
    fps: number;
    chunkCount: number;
    entityCount: number;
    mode: string;
  };
  setVirtualInput(input: { left?: boolean; right?: boolean; jump?: boolean; dash?: boolean }): void;
  save(): boolean;
  load(): boolean;
  switchLevel(level: 1 | 2): void;
  unlockAudio(): Promise<void>;
  destroy(): void;
}

export async function startVerticalSlice(canvas: HTMLCanvasElement): Promise<VerticalSliceHandle> {
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
    physics: '2d',
    physicsConfig: { gravity: { x: 0, y: -32 }, unitsPerMeter: 1 },
  });

  engine.resize(canvas.clientWidth || 1280, canvas.clientHeight || 720);
  engine.lighting.setBackend('lit');
  engine.lighting.setAmbient([0.35, 0.42, 0.58], 1.0);
  engine.cam.zoom(1.65);

  // Load procedural textures
  const tilesUrl = createTilesetUrl();
  const heroAsset = createHeroSheetAndAsepriteJson();
  const itemsAsset = createItemsSheetAndTexturePackerJson();
  const capeUrl = createCapeTextureUrl();
  const fontAsset = createBitmapFontAssets();

  const [tilesTex, heroTex, itemsTex, capeTex, fontTex] = await Promise.all([
    engine.loadTexture(tilesUrl, { filter: 'nearest' }),
    engine.loadTexture(heroAsset.url, { filter: 'nearest' }),
    engine.loadTexture(itemsAsset.url, { filter: 'nearest' }),
    engine.loadTexture(capeUrl, { filter: 'linear' }),
    engine.loadTexture(fontAsset.url, { filter: 'nearest' }),
  ]);

  // Parse external metadata formats via @hyperion/game-kit/parsers
  const heroAtlas = parseAseprite(heroAsset.asepriteJson);
  const itemsAtlas = parseTexturePacker(itemsAsset.tpJson);
  const hudFont = parseBMFont(fontAsset.fntText);

  // Synthesize WAV SFX (lazy audio unlock on user gesture)
  const sfxUrls = {
    jump: createSynthWavUrl(240, 560, 0.14),
    coin: createSynthWavUrl(660, 1180, 0.16),
    dash: createSynthWavUrl(180, 90, 0.12),
    save: createSynthWavUrl(440, 660, 0.18),
  };
  let audioReady = false;
  let sounds: Record<keyof typeof sfxUrls, SoundHandle> | null = null;
  const unlockAudio = async (): Promise<void> => {
    if (audioReady) return;
    audioReady = true;
    await engine.audio.init();
    const [jump, coin, dash, save] = await Promise.all([
      engine.audio.load(sfxUrls.jump, { bus: 'sfx' }),
      engine.audio.load(sfxUrls.coin, { bus: 'sfx' }),
      engine.audio.load(sfxUrls.dash, { bus: 'sfx' }),
      engine.audio.load(sfxUrls.save, { bus: 'sfx' }),
    ]);
    sounds = { jump, coin, dash, save };
    const btn = document.getElementById('btnAudio');
    if (btn) btn.textContent = 'Audio: On';
  };
  const playSfx = (key: keyof typeof sfxUrls): void => {
    if (sounds) engine.audio.play(sounds[key]);
  };

  // Input bindings
  engine.input.actions.pushContext('play', 10);
  engine.input.actions.bindAxis1D('play', 'moveX', {
    negative: [{ type: 'key', code: 'KeyA' }, { type: 'key', code: 'ArrowLeft' }],
    positive: [{ type: 'key', code: 'KeyD' }, { type: 'key', code: 'ArrowRight' }],
  });
  engine.input.actions.bindAction('play', 'jump', [
    { type: 'key', code: 'Space' },
    { type: 'key', code: 'KeyW' },
    { type: 'key', code: 'ArrowUp' },
  ]);
  engine.input.actions.bindAction('play', 'dash', [
    { type: 'key', code: 'ShiftLeft' },
    { type: 'key', code: 'ShiftRight' },
  ]);

  const tweens = new TweenManager(128);
  const timers = new TimerManager(64);
  const camCtrl = new CameraController(engine.cam, {
    dampingX: 8,
    dampingY: 6,
    deadzone: { width: 2.2, height: 1.4 },
    lookaheadFactor: 0.14,
    maxLookaheadX: 2.0,
    shakeMaxOffsetX: 0.45,
    shakeMaxOffsetY: 0.35,
    shakeMaxAngle: 0.025,
    traumaDecay: 2.2,
  });

  // Hero entity with synchronous KinematicCharacterController + Aseprite animator + state machine
  const hero = engine
    .spawn({ mode: '2d' })
    .position(3, 4)
    .scale(1.0, 1.0)
    .depth(1.0)
    .texture(heroTex)
    .receivesLight(true)
    .transparent()
    .rigidBody('kinematic')
    .collider('box', { width: 0.85, height: 0.96, friction: 0.05, restitution: 0 })
    .characterController()
    .characterConfig({ slide: true, snapToGround: 0.25 });

  const heroLight = engine
    .spawn({ mode: '2d' })
    .position(3, 4)
    .light({ type: 'point', color: [0.45, 0.85, 1.0], energy: 1.4, range: 9.0, falloff: 1.4, shadowIntensity: 0.85 });

  const heroAnimator = new SpriteAnimator();
  heroAnimator.addClips(clipsFromAtlas(heroAtlas));
  const heroSm = new AnimationStateMachine(heroAnimator);
  heroSm.addState({ name: 'idle', clip: 'idle' });
  heroSm.addState({ name: 'run', clip: 'run' });
  heroSm.addState({ name: 'jump', clip: 'jump' });
  heroSm.addState({ name: 'fall', clip: 'fall' });
  heroSm.addState({ name: 'dash', clip: 'dash' });
  heroSm.addTransition({ from: '*', to: 'dash', priority: 20, conditions: [{ param: 'dashing', op: 'truthy' }] });
  heroSm.addTransition({ from: '*', to: 'jump', priority: 10, conditions: [{ param: 'grounded', op: 'falsy' }, { param: 'vy', op: '>', value: 0.5 }] });
  heroSm.addTransition({ from: '*', to: 'fall', priority: 10, conditions: [{ param: 'grounded', op: 'falsy' }, { param: 'vy', op: '<=', value: 0.5 }] });
  heroSm.addTransition({ from: '*', to: 'run', priority: 5, conditions: [{ param: 'grounded', op: 'truthy' }, { param: 'absVx', op: '>', value: 0.3 }] });
  heroSm.addTransition({ from: '*', to: 'idle', priority: 1, conditions: [{ param: 'grounded', op: 'truthy' }, { param: 'absVx', op: '<=', value: 0.3 }] });
  heroSm.setInitialState('idle');

  // 4-bone skinned hero cape + BoneAttachment lantern tip (rest pose along +X matches createRibbonSkinnedMesh)
  const capeSkeleton = new Skeleton([
    { name: 'c0', parent: -1, length: 0.35, x: 0, y: 0, rotation: 0 },
    { name: 'c1', parent: 0, length: 0.35, x: 0.35, y: 0, rotation: 0 },
    { name: 'c2', parent: 1, length: 0.35, x: 0.35, y: 0, rotation: 0 },
    { name: 'c3', parent: 2, length: 0.35, x: 0.35, y: 0, rotation: 0 },
  ]);
  const capePose = new SkeletonPose(capeSkeleton);
  const capeAnim = new SkeletonAnimator(capeSkeleton, capePose);
  capeAnim.addClip({
    name: 'flutter',
    duration: 0.6,
    loop: true,
    tracks: [
      { bone: 'c1', property: 'rotation', keys: [{ time: 0, value: -0.18 }, { time: 0.3, value: 0.22 }, { time: 0.6, value: -0.18 }] },
      { bone: 'c2', property: 'rotation', keys: [{ time: 0, value: 0.25 }, { time: 0.3, value: -0.25 }, { time: 0.6, value: 0.25 }] },
      { bone: 'c3', property: 'rotation', keys: [{ time: 0, value: -0.2 }, { time: 0.3, value: 0.28 }, { time: 0.6, value: -0.2 }] },
    ],
  });
  capeAnim.play('flutter');
  const capeMesh = new SkinnedMesh2D(
    engine as never,
    capeSkeleton,
    capePose,
    capeTex,
    createRibbonSkinnedMesh({ boneCount: 4, segmentLength: 0.35, widthStart: 0.52, widthEnd: 0.2 }),
  );
  capeMesh.entity.depth(1.2);

  const capeTipSpark = engine
    .spawn({ mode: '2d' })
    .scale(0.14, 0.14)
    .depth(0.9)
    .tint(1.0, 0.85, 0.25, 1.0)
    .circle(0.08, { fill: [1.0, 0.85, 0.25, 1.0] });
  const capeTipAttach = new BoneAttachment(capePose, 'c3', capeTipSpark, { offsetX: 0.35, offsetY: 0 });

  // World-space BMFont label floating above start shrine
  const worldBanner = new BitmapText(engine as never, hudFont, fontTex, 'HYPERION C13', {
    fontSize: 0.7,
    anchorX: 0.5,
    anchorY: 0.5,
  });
  worldBanner.position(5, 7.5).depth(0.5);

  // Guardian 2-bone IK arm tracking hero
  const guardSkeleton = new Skeleton([
    { name: 'upper', parent: -1, length: 1.1, x: 0, y: 0, rotation: Math.PI / 2 },
    { name: 'lower', parent: 0, length: 1.0, x: 1.1, y: 0, rotation: 0 },
  ]);
  const guardPose = new SkeletonPose(guardSkeleton);
  const guardMesh = new SkinnedMesh2D(
    engine as never,
    guardSkeleton,
    guardPose,
    capeTex,
    createRibbonSkinnedMesh({ boneCount: 2, segmentLength: 1.0, widthStart: 0.28, widthEnd: 0.14, color: [0.6, 0.3, 1.0, 1.0] }),
  );
  guardMesh.entity.depth(1.5);

  // Level-scoped dynamic objects
  let currentLevel: 1 | 2 = 1;
  let currentMapData: TilemapData | null = null;
  let tilemap: ChunkedTilemap | null = null;
  let gems: GemRecord[] = [];
  let levelEntities: EntityHandle[] = [];
  let guardianAnchor: [number, number] | null = null;
  let score = 0;

  let facingRight = true;
  let grounded = false;
  let coyoteLeft = 0;
  let jumpBufferLeft = 0;
  let dashCooldown = 0;
  let dashTimeLeft = 0;
  let prevJumpDown = false;
  let prevDashDown = false;
  let virtualInput: { left?: boolean; right?: boolean; jump?: boolean; dash?: boolean } = {};
  let heroVx = 0;
  let heroVy = 0;

  let frameSamples = 0;
  let lastFpsTime = performance.now();
  let currentFps = 60;

  const scoreEl = document.getElementById('score');
  const totalGemsEl = document.getElementById('totalGems');
  const heroStateEl = document.getElementById('heroState');
  const fpsEl = document.getElementById('fps');
  const levelLabelEl = document.getElementById('levelLabel');

  const clearLevel = (): void => {
    tweens.clear();
    if (tilemap) {
      tilemap.destroy();
      tilemap = null;
    }
    for (const g of gems) g.entity.destroy();
    gems = [];
    for (const e of levelEntities) e.destroy();
    levelEntities = [];
    guardianAnchor = null;
  };

  const loadLevel = (levelIdx: 1 | 2, collectedSet?: Set<string>): void => {
    clearLevel();
    currentLevel = levelIdx;
    const mapData = levelIdx === 1
      ? parseTiledMap(createTiledLevel1Json())
      : parseLDtkProject(createLDtkLevel2Json());
    currentMapData = mapData;

    const texMap = new Map<number, TextureHandle>([[0, tilesTex]]);
    tilemap = new ChunkedTilemap(engine as never, mapData, texMap, {
      chunkSize: 16,
      tileUnitSize: 1,
      baseDepth: 3.0,
      depthStep: 0.4,
      cullMargin: 2,
    });
    tilemap.buildColliders({ mode: 'compound', layers: levelIdx === 1 ? ['ground'] : ['Ground'], friction: 0.25 });
    tilemap.buildOccluders({
      layers: levelIdx === 1 ? ['ground'] : ['Ground'],
      solidPredicate: (cell) => cell.localId !== 2,
      occluderLayers: 1,
      depthOffset: -0.75,
    });

    camCtrl.bounds = { minX: 0, maxX: tilemap.worldWidth, minY: 0, maxY: tilemap.worldHeight };

    const gemFrame = itemsAtlas.frames.get('gem.png')!;
    const slimeFrame = itemsAtlas.frames.get('slime.png')!;
    const torchFrame = itemsAtlas.frames.get('torch.png')!;

    let spawnX = 3;
    let spawnY = 4;
    const ppu = 16;

    for (const objLayer of mapData.objectLayers) {
      for (const obj of objLayer.objects) {
        const wx = obj.x / ppu;
        const wy = obj.y / ppu;
        const kind = obj.type || obj.name;

        if (kind === 'spawn' || kind === 'player') {
          spawnX = wx;
          spawnY = wy;
        } else if (kind === 'gem' || kind.startsWith('gem')) {
          const gid = String(obj.id);
          const ent = engine
            .spawn({ mode: '2d' })
            .position(wx, wy)
            .scale(0.85, 0.55)
            .rotation(-Math.PI / 2) // TexturePacker rotated=true compensation
            .depth(1.6)
            .texture(itemsTex)
            .uvRect(gemFrame.uvRect[0], gemFrame.uvRect[1], gemFrame.uvRect[2], gemFrame.uvRect[3])
            .transparent();
          const collected = collectedSet?.has(gid) ?? false;
          if (collected) ent.visible(false);
          else {
            tweens.toEntity(ent, 'y', wy + 0.25, 0.9, {
              from: wy - 0.1,
              easing: 'sineInOut',
              yoyo: true,
              repeat: Infinity,
            });
          }
          gems.push({ id: gid, entity: ent, x: wx, y: wy, collected });
        } else if (kind === 'torch') {
          const tEnt = engine
            .spawn({ mode: '2d' })
            .position(wx, wy)
            .scale(0.75, 1.0)
            .depth(1.6)
            .texture(itemsTex)
            .uvRect(torchFrame.uvRect[0], torchFrame.uvRect[1], torchFrame.uvRect[2], torchFrame.uvRect[3])
            .transparent();
          const lEnt = engine
            .spawn({ mode: '2d' })
            .position(wx, wy + 0.3)
            .light({ type: 'point', color: [1.0, 0.65, 0.25], energy: 2.4, range: 10.0, falloff: 1.4, shadowIntensity: 0.9 });
          levelEntities.push(tEnt, lEnt);
        } else if (kind === 'enemy') {
          const sEnt = engine
            .spawn({ mode: '2d' })
            .position(wx, wy)
            .scale(0.95, 0.8)
            .depth(1.6)
            .texture(itemsTex)
            .uvRect(slimeFrame.uvRect[0], slimeFrame.uvRect[1], slimeFrame.uvRect[2], slimeFrame.uvRect[3])
            .transparent();
          tweens.toEntity(sEnt, 'x', wx + 3.0, 1.8, {
            from: wx - 2.0,
            easing: 'quadInOut',
            yoyo: true,
            repeat: Infinity,
          });
          levelEntities.push(sEnt);
        } else if (kind === 'guardian') {
          guardianAnchor = [wx, wy];
          guardMesh.entity.position(wx, wy);
        }
      }
    }

    hero.teleport(spawnX, spawnY, 0, true);
    facingRight = true;
    heroVx = 0;
    heroVy = 0;
    camCtrl.setTarget(spawnX, spawnY);
    camCtrl.snapToTarget();
    worldBanner.position(spawnX + 2.5, Math.min(tilemap.worldHeight - 2, spawnY + 4.0));

    if (levelLabelEl) levelLabelEl.textContent = levelIdx === 1 ? 'LV1 · TILED' : 'LV2 · LDTK';
    if (totalGemsEl) totalGemsEl.textContent = String(gems.length);
    if (scoreEl) scoreEl.textContent = String(score);
  };

  const save = (): boolean => {
    try {
      const [hx, hy] = hero.position();
      const sceneJson = serializeSceneJson(serializeScene(engine));
      const payload: SavedState = {
        levelIndex: currentLevel,
        x: hx,
        y: hy,
        score,
        collectedIds: gems.filter((g) => g.collected).map((g) => g.id),
        sceneJson,
      };
      localStorage.setItem(SAVE_KEY, JSON.stringify(payload));
      playSfx('save');
      return true;
    } catch {
      return false;
    }
  };

  const load = (): boolean => {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return false;
      const saved = JSON.parse(raw) as SavedState;
      // Validate stored scene JSON via Hyperion's public Scene serializer
      parseSceneJson(saved.sceneJson);
      score = saved.score;
      heroVx = 0;
      heroVy = 0;
      loadLevel(saved.levelIndex, new Set(saved.collectedIds));
      hero.teleport(saved.x, saved.y, 0, true);
      camCtrl.setTarget(saved.x, saved.y);
      camCtrl.snapToTarget();
      if (scoreEl) scoreEl.textContent = String(score);
      return true;
    } catch {
      return false;
    }
  };

  // Wire HUD buttons
  document.getElementById('btnSave')?.addEventListener('click', () => { save(); });
  document.getElementById('btnLoad')?.addEventListener('click', () => { load(); });
  document.getElementById('btnLv1')?.addEventListener('click', () => { score = 0; loadLevel(1); });
  document.getElementById('btnLv2')?.addEventListener('click', () => { score = 0; loadLevel(2); });
  document.getElementById('btnAudio')?.addEventListener('click', () => { void unlockAudio(); });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'F5') { e.preventDefault(); save(); }
    if (e.code === 'F9') { e.preventDefault(); load(); }
  });

  // Load initial level (Tiled Lv1)
  loadLevel(1);

  // Main fixed-step gameplay hook
  engine.addHook('preTick', (dt) => {
    const moveAxis = engine.input.actions.getAxis('moveX');
    const moveInput = virtualInput.left ? -1 : virtualInput.right ? 1 : moveAxis;
    const jumpDown = Boolean(virtualInput.jump) || engine.input.actions.isActionDown('jump');
    const dashDown = Boolean(virtualInput.dash) || engine.input.actions.isActionDown('dash');
    const jumpJustPressed = jumpDown && !prevJumpDown;
    const dashJustPressed = dashDown && !prevDashDown;
    prevJumpDown = jumpDown;
    prevDashDown = dashDown;

    const [hx, hy] = hero.position();
    grounded = engine.physics.isGrounded(hero.id);

    if (grounded) coyoteLeft = 0.12;
    else coyoteLeft = Math.max(0, coyoteLeft - dt);

    if (jumpJustPressed) jumpBufferLeft = 0.12;
    else jumpBufferLeft = Math.max(0, jumpBufferLeft - dt);

    dashCooldown = Math.max(0, dashCooldown - dt);
    dashTimeLeft = Math.max(0, dashTimeLeft - dt);

    if (moveInput !== 0) facingRight = moveInput > 0;

    if (dashJustPressed && dashCooldown <= 0) {
      dashTimeLeft = 0.16;
      dashCooldown = 0.55;
      camCtrl.addTrauma(0.55);
      playSfx('dash');
      timers.after(0.16, () => { /* dash trail window closed */ });
    }

    let vx = heroVx;
    let vy = heroVy;

    if (dashTimeLeft > 0) {
      vx = (facingRight ? 1 : -1) * 16;
      vy = 0;
    } else {
      const targetVx = moveInput * 7.5;
      vx += (targetVx - vx) * Math.min(1, dt * 14);
      if (grounded && vy <= 0) {
        vy = -0.5;
      } else {
        vy = Math.max(-24, vy - 32 * dt);
      }
      if (jumpBufferLeft > 0 && coyoteLeft > 0) {
        vy = 13.5;
        jumpBufferLeft = 0;
        coyoteLeft = 0;
        playSfx('jump');
      }
    }

    heroVx = vx;
    heroVy = vy;
    hero.moveCharacter(vx * dt, vy * dt);
    heroLight.position(hx, hy + 0.35);

    // Update sprite state machine & Aseprite animator
    heroSm.setBool('grounded', grounded);
    heroSm.setBool('dashing', dashTimeLeft > 0);
    heroSm.setNumber('vy', vy);
    heroSm.setNumber('absVx', Math.abs(vx));
    const stateName = heroSm.update(dt);
    heroAnimator.applyTo(hero, { flipX: !facingRight });

    // Update 4-bone skinned hero cape keeping root at local (0,0) for compact culling radius
    const capeRootX = hx + (facingRight ? -0.35 : 0.35);
    const capeRootY = hy + 0.05;
    const capeBaseAngle = facingRight ? Math.PI : 0;
    const speedTilt = Math.max(-0.55, Math.min(0.55, vy * 0.04));
    capeAnim.setSpeed(1 + Math.min(2.5, Math.abs(vx) * 0.25));
    capeAnim.update(dt);
    capePose.setLocalPosition(0, 0, 0);
    capePose.setLocalRotation(0, capeBaseAngle + (facingRight ? -speedTilt : speedTilt));
    capePose.updateWorldTransforms();
    capeMesh.entity.position(capeRootX, capeRootY);
    capeMesh.update();
    // Place spark directly at bone c3 tip in world space
    const c3Off = 3 * 6;
    const cw = capePose.world;
    const tipLocalX = cw[c3Off + 0] * 0.35 + cw[c3Off + 4];
    const tipLocalY = cw[c3Off + 1] * 0.35 + cw[c3Off + 5];
    capeTipAttach.sync();
    capeTipSpark.position(capeRootX + tipLocalX, capeRootY + tipLocalY);

    // Guardian 2-bone IK arm tracks hero position
    if (guardianAnchor) {
      solveTwoBoneIK(guardPose, 0, 1, hx - guardianAnchor[0], hy - guardianAnchor[1], 1, 1);
      guardMesh.update();
    }

    // Gem pickup check
    for (const g of gems) {
      if (g.collected) continue;
      const [gx, gy] = g.entity.position();
      if (Math.hypot(hx - gx, hy - gy) < 1.05) {
        g.collected = true;
        g.entity.visible(false);
        score++;
        camCtrl.addTrauma(0.25);
        playSfx('coin');
        if (scoreEl) scoreEl.textContent = String(score);
      }
    }

    // Advance tweens, timers, camera controller, and tilemap (parallax + frustum cull + animated lava)
    tweens.update(dt);
    timers.update(dt);
    camCtrl.setTarget(hx, hy, vx, vy);
    camCtrl.update(dt);

    if (tilemap) {
      tilemap.update(dt, {
        x: engine.cam.x,
        y: engine.cam.y,
        width: engine.cam.width,
        height: engine.cam.height,
      });
    }

    // FPS HUD counter
    frameSamples++;
    const now = performance.now();
    if (now - lastFpsTime >= 500) {
      currentFps = Math.round((frameSamples * 1000) / (now - lastFpsTime));
      frameSamples = 0;
      lastFpsTime = now;
      if (fpsEl) fpsEl.textContent = String(currentFps);
    }
    if (heroStateEl) heroStateEl.textContent = stateName;
  });

  engine.start();

  const handle: VerticalSliceHandle = {
    engine,
    getState: () => {
      const [x, y] = hero.position();
      return {
        levelIndex: currentLevel,
        levelFormat: currentMapData?.format ?? 'tiled',
        x,
        y,
        vx: heroVx,
        vy: heroVy,
        score,
        totalGems: gems.length,
        heroState: heroSm.currentState ?? 'idle',
        grounded,
        fps: currentFps,
        chunkCount: tilemap?.chunkCount ?? 0,
        entityCount: engine.getEntities().length,
        mode: engine.mode,
      };
    },
    setVirtualInput: (inp) => { virtualInput = { ...inp }; },
    save,
    load,
    switchLevel: (lv) => { score = 0; loadLevel(lv); },
    unlockAudio,
    destroy: () => {
      clearLevel();
      capeMesh.destroy();
      guardMesh.destroy();
      worldBanner.destroy();
      engine.destroy();
    },
  };

  (window as unknown as { __verticalSlice?: VerticalSliceHandle }).__verticalSlice = handle;
  return handle;
}
