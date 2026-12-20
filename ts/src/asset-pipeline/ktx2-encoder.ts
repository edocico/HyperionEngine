import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { decodePng } from './png-codec';
import { buildRgba8Ktx2 } from './ktx2-node';

const execFileAsync = promisify(execFile);

/** Supported build-time KTX2 encoding targets. */
export type Ktx2Target = 'bc7' | 'astc' | 'etc2' | 'uastc' | 'etc1s' | 'rgba8';

/** Supported external KTX2/Basis CLI encoders. */
export type Ktx2EncoderTool = 'toktx' | 'basisu';

/** Injectable command runner for deterministic testing. */
export type ExecRunner = (
  bin: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface EncodeKtx2Options {
  readonly target: Ktx2Target;
  readonly outputPath?: string;
  readonly srgb?: boolean;
  readonly mipmaps?: boolean;
  readonly quality?: number;
  readonly zstdLevel?: number;
  readonly skipUpToDate?: boolean;
  readonly strict?: boolean;
  readonly tool?: Ktx2EncoderTool;
  readonly execRunner?: ExecRunner;
}

export interface EncodeKtx2Result {
  readonly status: 'encoded' | 'skipped-up-to-date' | 'skipped-missing-encoder';
  readonly inputPath: string;
  readonly outputPath: string;
  readonly target: Ktx2Target;
  readonly tool?: Ktx2EncoderTool | 'pure-ts';
  readonly command?: { readonly bin: string; readonly args: readonly string[] };
  readonly reason?: string;
}

export interface EncodeKtx2DirectoryOptions extends Omit<EncodeKtx2Options, 'target' | 'outputPath'> {
  readonly targets: readonly Ktx2Target[];
  readonly outDir?: string;
}

const defaultExecRunner: ExecRunner = async (bin, args) => {
  const res = await execFileAsync(bin, [...args]);
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

/** Detect whether `toktx` (KTX-Software) or `basisu` (Basis Universal) is available on `PATH`. */
export async function detectKtx2Encoder(opts?: {
  readonly preferred?: Ktx2EncoderTool;
  readonly execRunner?: ExecRunner;
}): Promise<Ktx2EncoderTool | null> {
  const runner = opts?.execRunner ?? defaultExecRunner;
  const order: Ktx2EncoderTool[] = opts?.preferred === 'basisu'
    ? ['basisu', 'toktx']
    : ['toktx', 'basisu'];

  for (const tool of order) {
    try {
      await runner(tool, tool === 'toktx' ? ['--version'] : ['-version']);
      return tool;
    } catch {
      // Try next encoder
    }
  }
  return null;
}

/** Build the CLI binary & argument list for `toktx` or `basisu`. */
export function buildKtx2EncoderCommand(
  tool: Ktx2EncoderTool,
  inputPath: string,
  outputPath: string,
  target: Exclude<Ktx2Target, 'rgba8'>,
  opts?: { readonly srgb?: boolean; readonly mipmaps?: boolean; readonly quality?: number; readonly zstdLevel?: number },
): { bin: Ktx2EncoderTool; args: string[] } {
  const srgb = opts?.srgb ?? true;
  const mipmaps = opts?.mipmaps ?? true;
  const zstdLevel = Math.max(1, Math.min(22, Math.floor(opts?.zstdLevel ?? 3)));
  const useEtc1s = target === 'etc1s' || target === 'etc2';

  if (tool === 'toktx') {
    const args: string[] = ['--t2'];
    if (useEtc1s) {
      args.push('--encode', 'etc1s');
      if (opts?.quality !== undefined) args.push('--qlevel', String(Math.max(1, Math.min(255, Math.floor(opts.quality)))));
    } else {
      args.push('--encode', 'uastc', '--zcmp', String(zstdLevel));
      if (opts?.quality !== undefined) args.push('--uastc_quality', String(Math.max(0, Math.min(4, Math.floor(opts.quality)))));
    }
    args.push('--assign_oetf', srgb ? 'srgb' : 'linear');
    if (mipmaps) args.push('--genmipmap');
    args.push(outputPath, inputPath);
    return { bin: 'toktx', args };
  }

  const args: string[] = ['-ktx2'];
  if (!useEtc1s) {
    args.push('-uastc', '-uastc_level', String(Math.max(0, Math.min(4, Math.floor(opts?.quality ?? 2)))));
  } else if (opts?.quality !== undefined) {
    args.push('-q', String(Math.max(1, Math.min(255, Math.floor(opts.quality)))));
  }
  if (!srgb) args.push('-linear');
  if (mipmaps) args.push('-mipmap');
  args.push('-output_file', outputPath, inputPath);
  return { bin: 'basisu', args };
}

function defaultOutputPathFor(inputPath: string, target: Ktx2Target, outDir?: string): string {
  const absIn = resolve(inputPath);
  const ext = extname(absIn);
  const base = absIn.slice(0, absIn.length - ext.length);
  const fileName = `${base.split(/[\\/]/).pop()}.${target}.ktx2`;
  return outDir ? resolve(outDir, fileName) : join(dirname(absIn), fileName);
}

/**
 * Encode a single source PNG into KTX2.
 * - `target: 'rgba8'` uses pure-TS `decodePng` + `buildRgba8Ktx2` (zero external CLI).
 * - Compressed targets invoke `toktx` / `basisu` and gracefully skip if missing
 *   (unless `strict: true` is set).
 */
export async function encodeKtx2(
  inputPath: string,
  opts: EncodeKtx2Options,
): Promise<EncodeKtx2Result> {
  const absIn = resolve(inputPath);
  const absOut = opts.outputPath ? resolve(opts.outputPath) : defaultOutputPathFor(absIn, opts.target);

  if (opts.skipUpToDate && existsSync(absOut) && existsSync(absIn)) {
    const inMtime = statSync(absIn).mtimeMs;
    const outMtime = statSync(absOut).mtimeMs;
    if (outMtime >= inMtime) {
      return {
        status: 'skipped-up-to-date',
        inputPath: absIn,
        outputPath: absOut,
        target: opts.target,
      };
    }
  }

  const outDir = dirname(absOut);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  if (opts.target === 'rgba8') {
    const img = decodePng(readFileSync(absIn));
    const ktxBuf = buildRgba8Ktx2(img.data, img.width, img.height, { srgb: opts.srgb ?? true });
    writeFileSync(absOut, ktxBuf);
    return {
      status: 'encoded',
      inputPath: absIn,
      outputPath: absOut,
      target: 'rgba8',
      tool: 'pure-ts',
    };
  }

  const runner = opts.execRunner ?? defaultExecRunner;
  const tool = opts.tool ?? (await detectKtx2Encoder({ execRunner: runner }));
  if (!tool) {
    const cmd = buildKtx2EncoderCommand('toktx', absIn, absOut, opts.target, opts);
    const reason = 'Neither toktx (KTX-Software) nor basisu (Basis Universal) was found on PATH.';
    if (opts.strict) {
      throw new Error(`KTX2 encoder missing for target '${opts.target}': ${reason}`);
    }
    return {
      status: 'skipped-missing-encoder',
      inputPath: absIn,
      outputPath: absOut,
      target: opts.target,
      command: cmd,
      reason,
    };
  }

  const cmd = buildKtx2EncoderCommand(tool, absIn, absOut, opts.target, opts);
  try {
    await runner(cmd.bin, cmd.args);
    return {
      status: 'encoded',
      inputPath: absIn,
      outputPath: absOut,
      target: opts.target,
      tool,
      command: cmd,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && !opts.strict) {
      return {
        status: 'skipped-missing-encoder',
        inputPath: absIn,
        outputPath: absOut,
        target: opts.target,
        tool,
        command: cmd,
        reason: `Encoder executable '${cmd.bin}' not found.`,
      };
    }
    throw err;
  }
}

function collectPngs(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) collectPngs(abs, out);
    else if (e.isFile() && extname(e.name).toLowerCase() === '.png') out.push(abs);
  }
}

/** Recursively encode all `.png` files under `dir` into each requested KTX2 target. */
export async function encodeKtx2Directory(
  dir: string,
  opts: EncodeKtx2DirectoryOptions,
): Promise<EncodeKtx2Result[]> {
  const absDir = resolve(dir);
  const pngs: string[] = [];
  if (existsSync(absDir)) collectPngs(absDir, pngs);

  const results: EncodeKtx2Result[] = [];
  for (const png of pngs) {
    for (const target of opts.targets) {
      const outputPath = defaultOutputPathFor(png, target, opts.outDir);
      results.push(await encodeKtx2(png, { ...opts, target, outputPath }));
    }
  }
  return results;
}
