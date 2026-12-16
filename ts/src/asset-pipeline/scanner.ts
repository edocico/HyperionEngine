import { readdirSync, readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { parseImageDimensions } from './image-dimensions';
import { parseKTX2Header } from './ktx2-node';

const TEXTURE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ktx2']);

export interface TextureEntry {
  /** PascalCase constant name (e.g., "OrcBody") */
  name: string;
  /** URL path relative to public dir (e.g., "/textures/orc-body.png") */
  path: string;
  /** Pixel width */
  width: number;
  /** Pixel height */
  height: number;
  /** Whether this is a KTX2 compressed texture */
  compressed: boolean;
}

/**
 * Convert a relative path/filename (without extension) to a valid PascalCase TypeScript identifier.
 * Splits on any non-alphanumeric run, prefixes `_` if starting with a digit, and falls back to `Asset` if empty.
 */
export function toPascalCase(name: string): string {
  const pascal = name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
  if (pascal.length === 0) return 'Asset';
  return /^[0-9]/.test(pascal) ? `_${pascal}` : pascal;
}

/**
 * Extract image dimensions by reading binary headers via pure-TS parser.
 * Returns { width, height } or null if the file cannot be read or parsed.
 */
function getImageDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const buf = readFileSync(filePath);
    return parseImageDimensions(buf);
  } catch {
    return null;
  }
}

function collectTextureFiles(
  dir: string,
  relPrefix: string,
  out: Array<{ absPath: string; relPath: string }>,
): void {
  const dirents = readdirSync(dir, { withFileTypes: true });
  const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const dirent of sorted) {
    const absPath = join(dir, dirent.name);
    const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      collectTextureFiles(absPath, relPath, out);
    } else if (dirent.isFile()) {
      const ext = extname(dirent.name).toLowerCase();
      if (TEXTURE_EXTENSIONS.has(ext)) {
        out.push({ absPath, relPath });
      }
    }
  }
}

/**
 * Recursively scan a directory for texture files and extract metadata.
 * @param textureDir — Absolute path to the texture directory
 * @param publicDir — URL path prefix (default: root `/`)
 */
export function scanTextures(textureDir: string, publicDir?: string): TextureEntry[] {
  const files: Array<{ absPath: string; relPath: string }> = [];
  collectTextureFiles(textureDir, '', files);

  const normalizedPrefix = publicDir
    ? publicDir.replace(/\\/g, '/').replace(/\/+$/, '')
    : '';

  const usedNames = new Set<string>();
  const entries: TextureEntry[] = [];

  for (const { absPath, relPath } of files) {
    const ext = extname(relPath).toLowerCase();
    const relWithoutExt = relPath.slice(0, -ext.length);
    const baseName = toPascalCase(relWithoutExt);

    let constantName = baseName;
    if (usedNames.has(constantName)) {
      let suffix = 2;
      while (usedNames.has(`${baseName}_${suffix}`)) {
        suffix++;
      }
      constantName = `${baseName}_${suffix}`;
    }
    usedNames.add(constantName);

    let width = 0;
    let height = 0;
    let compressed = false;

    if (ext === '.ktx2') {
      try {
        const buf = readFileSync(absPath);
        const header = parseKTX2Header(buf);
        if (header) {
          width = header.width;
          height = header.height;
          compressed = header.compressed;
        }
      } catch {
        // Leave defaults if unreadable
      }
    } else {
      const dims = getImageDimensions(absPath);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }

    const urlPath = normalizedPrefix
      ? `${normalizedPrefix}/${relPath}`
      : `/${relPath}`;

    entries.push({ name: constantName, path: urlPath, width, height, compressed });
  }

  return entries;
}
