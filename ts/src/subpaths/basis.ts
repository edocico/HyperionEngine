/// <reference types="@webgpu/types" preserve="true" />
/**
 * Modular KTX2 / Basis Universal texture compression & streaming subpath
 * (`hyperion-engine/basis`).
 */
export { parseKTX2, isKTX2, VK_FORMAT } from '../ktx2-parser';
export type { KTX2Container } from '../ktx2-parser';
export { BasisTranscoder } from '../basis-transcoder';
export type { TranscodeTarget, TranscodeResult, TranscodeMipResult } from '../basis-transcoder';
export { BasisWorkerPool } from '../basis-worker-pool';
export { KTX2StreamLoader } from '../ktx2-stream-loader';
export type { KTX2StreamHeader, KTX2LevelInfo } from '../ktx2-stream-loader';
export { StreamingScheduler, DEFAULT_STREAMING_CONFIG } from '../texture-streaming';
export type { StreamingConfig, TextureStreamState } from '../texture-streaming';
export { detectCompressedFormat } from '../capabilities';
