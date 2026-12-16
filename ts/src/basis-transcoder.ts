/**
 * Lazy-loaded wrapper around the vendored Basis Universal WASM transcoder.
 *
 * Singleton: WASM module loaded once on first use.
 * Uses the KTX2File high-level API from the Basis module for transcoding.
 */

export type TranscodeTarget = 'bc7' | 'astc' | 'etc2' | 'rgba8';

export interface TranscodeResult {
  width: number;
  height: number;
  data: Uint8Array;
  format: GPUTextureFormat;
}

export interface TranscodeMipResult {
  level: number;
  width: number;
  height: number;
  data: Uint8Array;
  format: GPUTextureFormat;
}

/** Basis Universal format enum values (from basis_transcoder.js). */
const BASIS_FORMAT = {
  cTFETC2_RGBA: 1,
  cTFBC7: 6,
  cTFASTC_4x4: 10,
  cTFRGBA32: 13,
} as const;

/** Minimal type for the Basis Universal WASM module API. */
interface BasisModule {
  initializeBasis(): void;
  KTX2File: new (data: Uint8Array) => BasisKTX2File;
}

interface BasisKTX2File {
  isValid(): boolean;
  getWidth(): number;
  getHeight(): number;
  getHasAlpha(): boolean;
  getLevels(): number;
  isUASTC(): boolean;
  isETC1S(): boolean;
  startTranscoding(): boolean;
  getImageTranscodedSizeInBytes(
    levelIndex: number,
    layerIndex: number,
    faceIndex: number,
    format: number,
  ): number;
  transcodeImage(
    dst: Uint8Array,
    levelIndex: number,
    layerIndex: number,
    faceIndex: number,
    format: number,
    getAlphaForOpaqueFormats: number,
    channel0: number,
    channel1: number,
  ): boolean;
  close(): void;
  delete(): void;
}

export class BasisTranscoder {
  private static instance: BasisTranscoder | null = null;
  private static initPromise: Promise<BasisTranscoder> | null = null;
  private module: BasisModule;

  private constructor(module: BasisModule) {
    this.module = module;
  }

  /**
   * Get or create the singleton transcoder instance.
   * Lazily loads the Basis Universal WASM module on first call.
   * The entire init flow is cached in a single promise to prevent
   * concurrent callers from duplicating initialization.
   */
  static async getInstance(): Promise<BasisTranscoder> {
    if (BasisTranscoder.instance) return BasisTranscoder.instance;

    if (!BasisTranscoder.initPromise) {
      let pending: Promise<BasisTranscoder>;
      pending = BasisTranscoder.loadAndInit().catch((err) => {
        if (BasisTranscoder.initPromise === pending) {
          BasisTranscoder.initPromise = null;
        }
        throw err;
      });
      BasisTranscoder.initPromise = pending;
    }

    return BasisTranscoder.initPromise;
  }

  private static async loadAndInit(): Promise<BasisTranscoder> {
    const mod = (await import('../vendor/basis_transcoder.js')) as Record<string, unknown>;
    let createModule = (
      typeof mod.default === 'function'
        ? mod.default
        : typeof (mod.default as { default?: unknown } | undefined)?.default === 'function'
          ? (mod.default as { default: unknown }).default
          : typeof (globalThis as unknown as { BASIS?: unknown }).BASIS === 'function'
            ? (globalThis as unknown as { BASIS?: unknown }).BASIS
            : null
    ) as ((opts: Record<string, unknown>) => Promise<BasisModule>) | null;
    if (!createModule && typeof fetch === 'function') {
      const scriptUrl = new URL('../vendor/basis_transcoder.js', import.meta.url);
      const res = await fetch(scriptUrl);
      if (res.ok) {
        const code = await res.text();
        const factory = new Function(`${code}\nreturn typeof BASIS === 'function' ? BASIS : null;`) as () => typeof createModule;
        createModule = factory();
      }
    }
    if (typeof createModule !== 'function') {
      throw new Error('BasisTranscoder: BASIS module factory not found');
    }
    const basisWasmUrl = new URL('../vendor/basis_transcoder.wasm', import.meta.url);
    let initOpts: Record<string, unknown>;
    if (basisWasmUrl.protocol === 'file:') {
      const fsModule = 'node:fs/promises';
      const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
        readFile: (path: URL) => Promise<Uint8Array>;
      };
      initOpts = { wasmBinary: await readFile(basisWasmUrl) };
    } else {
      initOpts = { locateFile: () => basisWasmUrl.href };
    }
    const module = await (createModule(initOpts) as Promise<BasisModule>);
    module.initializeBasis();
    BasisTranscoder.instance = new BasisTranscoder(module);
    return BasisTranscoder.instance;
  }

  /**
   * Transcode a KTX2 file's level 0 image to the target GPU format.
   * The input must be the complete KTX2 file as a Uint8Array.
   */
  transcode(fileData: Uint8Array, target: TranscodeTarget): TranscodeResult {
    const basisFormat = BasisTranscoder.mapTargetToBasisFormat(target);
    const gpuFormat = BasisTranscoder.mapTargetToGPUFormat(target);

    const ktx2File = new this.module.KTX2File(fileData);
    try {
      if (!ktx2File.isValid()) {
        throw new Error('BasisTranscoder: invalid KTX2 file');
      }

      const width = ktx2File.getWidth();
      const height = ktx2File.getHeight();

      if (!ktx2File.startTranscoding()) {
        throw new Error('BasisTranscoder: startTranscoding() failed');
      }

      const dstSize = ktx2File.getImageTranscodedSizeInBytes(
        0,
        0,
        0,
        basisFormat,
      );
      const dst = new Uint8Array(dstSize);

      if (
        !ktx2File.transcodeImage(dst, 0, 0, 0, basisFormat, 0, -1, -1)
      ) {
        throw new Error('BasisTranscoder: transcodeImage() failed');
      }

      return { width, height, data: dst, format: gpuFormat };
    } finally {
      ktx2File.close();
      ktx2File.delete();
    }
  }

  /**
   * Transcode every mip level (`0 .. levels - 1`) of a KTX2 file into the
   * target GPU format.
   */
  transcodeAllMips(fileData: Uint8Array, target: TranscodeTarget): TranscodeMipResult[] {
    const basisFormat = BasisTranscoder.mapTargetToBasisFormat(target);
    const gpuFormat = BasisTranscoder.mapTargetToGPUFormat(target);

    const ktx2File = new this.module.KTX2File(fileData);
    try {
      if (!ktx2File.isValid()) {
        throw new Error('BasisTranscoder: invalid KTX2 file');
      }

      const baseWidth = ktx2File.getWidth();
      const baseHeight = ktx2File.getHeight();
      const levels = Math.max(1, ktx2File.getLevels());

      if (!ktx2File.startTranscoding()) {
        throw new Error('BasisTranscoder: startTranscoding() failed');
      }

      const results: TranscodeMipResult[] = [];
      for (let level = 0; level < levels; level++) {
        const dstSize = ktx2File.getImageTranscodedSizeInBytes(level, 0, 0, basisFormat);
        const dst = new Uint8Array(dstSize);
        if (!ktx2File.transcodeImage(dst, level, 0, 0, basisFormat, 0, -1, -1)) {
          throw new Error(`BasisTranscoder: transcodeImage() failed at mip ${level}`);
        }
        results.push({
          level,
          width: Math.max(1, baseWidth >> level),
          height: Math.max(1, baseHeight >> level),
          data: dst,
          format: gpuFormat,
        });
      }
      return results;
    } finally {
      ktx2File.close();
      ktx2File.delete();
    }
  }

  /** Map TranscodeTarget to WebGPU texture format string. */
  static mapTargetToGPUFormat(target: TranscodeTarget): GPUTextureFormat {
    switch (target) {
      case 'bc7':
        return 'bc7-rgba-unorm';
      case 'astc':
        return 'astc-4x4-unorm';
      case 'etc2':
        return 'etc2-rgba8unorm';
      case 'rgba8':
        return 'rgba8unorm';
    }
  }

  /** Map TranscodeTarget to Basis Universal format enum value. */
  static mapTargetToBasisFormat(target: TranscodeTarget): number {
    switch (target) {
      case 'bc7':
        return BASIS_FORMAT.cTFBC7;
      case 'astc':
        return BASIS_FORMAT.cTFASTC_4x4;
      case 'etc2':
        return BASIS_FORMAT.cTFETC2_RGBA;
      case 'rgba8':
        return BASIS_FORMAT.cTFRGBA32;
    }
  }

  /** Calculate bytesPerRow for writeTexture with block-compressed data. */
  static blockBytesPerRow(width: number, target: TranscodeTarget): number {
    if (target === 'rgba8') return width * 4;
    // BC7, ASTC 4x4, and ETC2 RGBA8: 4x4 blocks, 16 bytes each
    return Math.ceil(width / 4) * 16;
  }
}
