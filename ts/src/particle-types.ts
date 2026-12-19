/**
 * GPU particle system types and constants.
 *
 * Particles are NOT ECS entities. They live entirely on the GPU,
 * managed by compute shaders for simulation and instanced rendering.
 */

/** Branded type for particle emitter handles. */
export type ParticleHandle = number & { readonly __brand: 'ParticleHandle' };

/** Coordinate space for simulated particles. */
export type ParticleSpace = 'world' | 'local';

/** Pipeline blend mode for particle rendering. */
export type ParticleBlendMode = 'alpha' | 'additive';

/** Emission shape descriptor evaluated on the GPU at spawn time. */
export type ParticleEmissionShape =
  | { readonly type: 'point' }
  | { readonly type: 'circle'; readonly radius: number; readonly edgeOnly?: boolean }
  | { readonly type: 'ring'; readonly innerRadius: number; readonly outerRadius: number }
  | { readonly type: 'box'; readonly width: number; readonly height: number }
  | { readonly type: 'cone'; readonly angle: number; readonly radius?: number; readonly direction?: number };

/** Scheduled emission burst triggered at a fixed emitter elapsed time. */
export interface ParticleBurst {
  readonly time: number;
  readonly count: number;
}

/** Color-over-lifetime gradient stop (`t` in `[0, 1]`). */
export interface ParticleColorStop {
  readonly t: number;
  readonly color: readonly [number, number, number, number];
}

/** Size-over-lifetime curve stop (`t` in `[0, 1]`). */
export interface ParticleSizeStop {
  readonly t: number;
  readonly size: number;
}

/** Sprite-sheet flipbook animation configuration. */
export interface ParticleFlipbookConfig {
  readonly cols: number;
  readonly rows: number;
  readonly fps: number;
  readonly loop?: boolean;
  readonly randomStart?: boolean;
}

/** Curl-like procedural turbulence force field. */
export interface ParticleTurbulence {
  readonly strength: number;
  readonly frequency: number;
  readonly speed?: number;
}

/** Point attractor / repulsor force (negative strength repels). */
export interface ParticleAttractor {
  readonly x: number;
  readonly y: number;
  readonly strength: number;
  readonly radius: number;
}

/** Configuration for a particle emitter (100% backwards-compatible with v1). */
export interface ParticleEmitterConfig {
  maxParticles: number;
  emissionRate: number;
  lifetime: [number, number];
  velocityMin: [number, number];
  velocityMax: [number, number];
  colorStart: [number, number, number, number];
  colorEnd: [number, number, number, number];
  sizeStart: number;
  sizeEnd: number;
  gravity: [number, number];

  // --- C5.4 optional extensions ---
  /** Static world position when no entity is tracked (default `[0, 0]`). */
  position?: [number, number];
  /** World Z depth used when projecting particles into `scene-hdr` (default `0`). */
  depth?: number;
  /** Simulation space: `'world'` (default) or `'local'` (follows emitter transform). */
  space?: ParticleSpace;
  /** Hardware blend mode: `'alpha'` (default) or `'additive'`. */
  blendMode?: ParticleBlendMode;
  /** Sample `lightBuffer` layer 0 when true (default `false`). */
  receivesLight?: boolean;
  /** Optional packed texture handle (0 or undefined = procedural soft circle). */
  texture?: number;
  /** Optional sprite-sheet flipbook layout. */
  flipbook?: ParticleFlipbookConfig;
  /** Initial rotation range in radians `[min, max]`. */
  rotation?: [number, number];
  /** Angular velocity range in radians/s `[min, max]`. */
  angularVelocity?: [number, number];
  /** When true, orient particle quad along its velocity vector. */
  alignToVelocity?: boolean;
  /** Emission shape (default `{ type: 'point' }`). */
  shape?: ParticleEmissionShape;
  /** When true, emitter fires initial bursts and stops continuous emission once elapsed. */
  oneShot?: boolean;
  /** Scheduled bursts triggered by elapsed emitter time. */
  bursts?: ParticleBurst[];
  /** Optional multi-stop color-over-lifetime gradient (up to 4 stops used on GPU). */
  colorStops?: ParticleColorStop[];
  /** Optional multi-stop size-over-lifetime curve (up to 4 stops used on GPU). */
  sizeStops?: ParticleSizeStop[];
  /** Linear velocity damping coefficient (`>= 0`, `exp(-drag * dt)`). */
  drag?: number;
  /** Optional procedural turbulence field. */
  turbulence?: ParticleTurbulence;
  /** Optional point attractors / repulsors (up to 2 used on GPU). */
  attractors?: ParticleAttractor[];
}

/** Sensible defaults for a particle emitter. */
export const DEFAULT_PARTICLE_CONFIG: ParticleEmitterConfig = {
  maxParticles: 1000,
  emissionRate: 100,
  lifetime: [0.5, 2.0],
  velocityMin: [-20, -20],
  velocityMax: [20, 20],
  colorStart: [1, 1, 1, 1],
  colorEnd: [1, 1, 1, 0],
  sizeStart: 4,
  sizeEnd: 0,
  gravity: [0, 0],
};

/** Number of f32 values per particle in the GPU buffer (C5.4: 16 f32 = 64 bytes). */
export const PARTICLE_STRIDE_FLOATS = 16;

/** Byte size of a single particle in the GPU buffer (C5.4: 64 bytes). */
export const PARTICLE_STRIDE_BYTES = PARTICLE_STRIDE_FLOATS * 4;
