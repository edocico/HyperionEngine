import { BasisTranscoder, type TranscodeTarget } from './basis-transcoder';

interface BasisWorkerRequest {
  type: 'transcode';
  requestId: number;
  fileBuffer: ArrayBuffer;
  target: TranscodeTarget;
}

self.onmessage = async (event: MessageEvent<BasisWorkerRequest>) => {
  const msg = event.data;
  if (!msg || msg.type !== 'transcode') return;
  try {
    const transcoder = await BasisTranscoder.getInstance();
    const mips = transcoder.transcodeAllMips(new Uint8Array(msg.fileBuffer), msg.target);
    const transfers: ArrayBuffer[] = [];
    const payload = mips.map((m) => {
      const buf = m.data.byteOffset === 0 && m.data.byteLength === m.data.buffer.byteLength
        ? (m.data.buffer as ArrayBuffer)
        : m.data.slice().buffer;
      transfers.push(buf);
      return {
        level: m.level,
        width: m.width,
        height: m.height,
        format: m.format,
        buffer: buf,
      };
    });
    (self as unknown as { postMessage: (d: unknown, t?: Transferable[]) => void }).postMessage(
      { type: 'transcode-result', requestId: msg.requestId, ok: true, mips: payload },
      transfers,
    );
  } catch (err) {
    (self as unknown as { postMessage: (d: unknown) => void }).postMessage({
      type: 'transcode-result',
      requestId: msg.requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
