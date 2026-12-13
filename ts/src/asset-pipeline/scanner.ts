import { readdirSync, readFileSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { parseImageDimensions } from './image-dimensions';
import { parseKTX2Header } from './ktx2-node';

const TEXTURE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ktx2']);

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
 * Convert a filename (without extension) to PascalCase.
 * Handles kebab-case and snake_case.
 */
export function toPascalCase(name: string): string {
  return name
    .split(/[-_]/)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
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

/**
 * Scan a directory for texture files and extract metadata.
 * @param textureDir — Absolute path to the texture directory
 * @param publicDir — URL path prefix (default: directory name)
 */
export function scanTextures(textureDir: string, publicDir?: string): TextureEntry[] {
  const files = readdirSync(textureDir);
  const entries: TextureEntry[] = [];

  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (!TEXTURE_EXTENSIONS.has(ext)) continue;

    const filePath = join(textureDir, file);
    const nameWithoutExt = basename(file, ext);
    const constantName = toPascalCase(nameWithoutExt);

    let width = 0;
    let height = 0;
    let compressed = false;

    if (ext === '.ktx2') {
      const buf = readFileSync(filePath);
      const header = parseKTX2Header(buf);
      if (header) {
        width = header.width;
        height = header.height;
        compressed = true;
      }
    } else {
      const dims = getImageDimensions(filePath);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }

    const urlPath = publicDir
      ? `${publicDir}/${file}`
      : `/${file}`;

    entries.push({ name: constantName, path: urlPath, width, height, compressed });
  }

  return entries;
}
