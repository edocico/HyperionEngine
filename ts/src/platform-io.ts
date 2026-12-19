/**
 * Node/Vitest platform I/O adapter for reading local `file:` URLs and remote HTTP URLs.
 *
 * In browser distribution bundles (`dist-lib/`), `scripts/build-lib.mjs` aliases this
 * module to `./platform-io.browser.ts`, ensuring zero `node:fs` references leak into
 * Webpack 5 / Next.js / Rollup / esbuild / Vanilla ESM client bundles.
 */
export function isFileUrl(url: URL): boolean {
  return url.protocol === 'file:';
}

export async function readUrlBytes(url: URL): Promise<ArrayBuffer> {
  if (isFileUrl(url)) {
    const fsModule = 'node:fs/promises';
    const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
      readFile: (path: URL) => Promise<Uint8Array>;
    };
    const raw = await readFile(url);
    return raw.buffer instanceof ArrayBuffer &&
      raw.byteOffset === 0 &&
      raw.byteLength === raw.buffer.byteLength
      ? raw.buffer
      : raw.slice().buffer;
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url.href}`);
  }
  return await response.arrayBuffer();
}
