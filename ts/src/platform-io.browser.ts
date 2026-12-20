/**
 * Browser-only platform I/O adapter aliased by `scripts/build-lib.mjs` into `dist-lib/`.
 * Strictly uses `fetch` with zero Node built-in references or dynamic specifier imports.
 */
export function isFileUrl(url: URL): boolean {
  return url.protocol === 'file:';
}

export async function readUrlBytes(url: URL): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url.href}`);
  }
  return await response.arrayBuffer();
}
