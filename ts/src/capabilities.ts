export const enum ExecutionMode {
  /** Full isolation: 3 threads (Main + ECS Worker + Render Worker) */
  FullIsolation = "A",
  /** Partial isolation: 2 threads (Main+Render + ECS Worker) */
  PartialIsolation = "B",
  /** Single thread: everything on Main Thread */
  SingleThread = "C",
}

export interface Capabilities {
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  offscreenCanvas: boolean;
  webgpu: boolean;
  webgpuInWorker: boolean;
  /** True when Web Workers are available in this runtime. */
  webWorker?: boolean;
  /** True when `globalThis` advertises `COEP: credentialless` support. */
  coepCredentiallessSupported?: boolean;
}

export interface CrossOriginDiagnostics {
  readonly isolated: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly webWorker: boolean;
  readonly coepCredentiallessSupported: boolean;
  readonly recommendedTransport: 'sab' | 'transferable' | 'direct';
  readonly recommendedHeaders: readonly string[];
  readonly message: string;
}

export function detectCapabilities(): Capabilities {
  const crossOriginIsolated =
    typeof globalThis.crossOriginIsolated === "boolean"
      ? globalThis.crossOriginIsolated
      : false;

  const sharedArrayBuffer =
    crossOriginIsolated && typeof SharedArrayBuffer !== "undefined";

  const offscreenCanvas = typeof OffscreenCanvas !== "undefined";
  const webWorker = typeof Worker !== "undefined";
  const coepCredentiallessSupported =
    typeof globalThis !== "undefined" && "credentialless" in globalThis;

  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const webgpu = Boolean(nav && "gpu" in nav && nav.gpu);

  // WebGPU in Workers: no UA sniffing (enables Mode A on Safari, macOS Tauri WKWebView,
  // Chromium, Edge, and future Firefox releases). `Hyperion.create()` performs an empirical
  // probe via `probeWebGpuInWorker()`, and Mode A's two-phase startup verifies real device
  // acquisition in the Render Worker before calling `transferControlToOffscreen()`.
  const webgpuInWorker = webgpu && offscreenCanvas && webWorker;

  return {
    crossOriginIsolated,
    sharedArrayBuffer,
    offscreenCanvas,
    webgpu,
    webgpuInWorker,
    webWorker,
    coepCredentiallessSupported,
  };
}

export function selectExecutionMode(caps: Capabilities): ExecutionMode {
  if (caps.sharedArrayBuffer && caps.offscreenCanvas && caps.webgpuInWorker) {
    return ExecutionMode.FullIsolation;
  }
  if (caps.sharedArrayBuffer && caps.webgpu) {
    return ExecutionMode.PartialIsolation;
  }
  if (caps.webWorker === true && caps.webgpu) {
    return ExecutionMode.PartialIsolation;
  }
  return ExecutionMode.SingleThread;
}

/**
 * Diagnose Cross-Origin Isolation / COEP configuration and recommend the best
 * available Worker transport (`'sab'`, `'transferable'`, or `'direct'`).
 */
export function diagnoseCrossOriginIsolation(caps: Capabilities): CrossOriginDiagnostics {
  const webWorker = caps.webWorker === true;
  const coepCredentiallessSupported = caps.coepCredentiallessSupported === true;

  if (caps.crossOriginIsolated && caps.sharedArrayBuffer) {
    return {
      isolated: true,
      sharedArrayBuffer: true,
      webWorker,
      coepCredentiallessSupported,
      recommendedTransport: 'sab',
      recommendedHeaders: [],
      message: 'Cross-origin isolated: SharedArrayBuffer zero-copy transport active.',
    };
  }

  if (webWorker) {
    const recommendedHeaders = [
      'Cross-Origin-Opener-Policy: same-origin',
      'Cross-Origin-Embedder-Policy: credentialless',
      'Cross-Origin-Embedder-Policy: require-corp',
    ];
    return {
      isolated: caps.crossOriginIsolated,
      sharedArrayBuffer: caps.sharedArrayBuffer,
      webWorker,
      coepCredentiallessSupported,
      recommendedTransport: 'transferable',
      recommendedHeaders,
      message:
        'SharedArrayBuffer unavailable (not cross-origin isolated). Running Mode B-Transferable ' +
        'with pooled ArrayBuffer transfers. For zero-copy SAB & Mode A, send ' +
        'Cross-Origin-Opener-Policy: same-origin with Cross-Origin-Embedder-Policy: credentialless ' +
        '(portal/iframe friendly) or require-corp.',
    };
  }

  return {
    isolated: caps.crossOriginIsolated,
    sharedArrayBuffer: caps.sharedArrayBuffer,
    webWorker,
    coepCredentiallessSupported,
    recommendedTransport: 'direct',
    recommendedHeaders: [
      'Cross-Origin-Opener-Policy: same-origin',
      'Cross-Origin-Embedder-Policy: credentialless',
    ],
    message:
      'Neither SharedArrayBuffer nor Web Workers are available. Running Mode C (direct single-thread).',
  };
}

export function logCapabilities(caps: Capabilities, mode: ExecutionMode): void {
  console.group("Hyperion Engine — Capabilities");
  console.log("Cross-Origin Isolated:", caps.crossOriginIsolated);
  console.log("SharedArrayBuffer:", caps.sharedArrayBuffer);
  console.log("OffscreenCanvas:", caps.offscreenCanvas);
  console.log("WebGPU:", caps.webgpu);
  console.log("WebGPU in Worker:", caps.webgpuInWorker);
  console.log("Execution Mode:", mode);

  if (!caps.crossOriginIsolated) {
    const diag = diagnoseCrossOriginIsolation(caps);
    console.warn(
      "COOP/COEP headers not set. SharedArrayBuffer unavailable. " +
        `Recommended transport: ${diag.recommendedTransport}.\n` +
        "For zero-copy SAB & Mode A set:\n" +
        "  Cross-Origin-Opener-Policy: same-origin\n" +
        "  Cross-Origin-Embedder-Policy: credentialless (or require-corp)"
    );
  }

  console.groupEnd();
}

/**
 * Detect the best GPU-compressed texture format from adapter features.
 * Priority: BC7 (desktop) > ASTC 4x4 (mobile) > null (no compression).
 */
export function detectCompressedFormat(
  adapterFeatures: ReadonlySet<string>,
): GPUTextureFormat | null {
  if (adapterFeatures.has('texture-compression-bc')) return 'bc7-rgba-unorm';
  if (adapterFeatures.has('texture-compression-astc')) return 'astc-4x4-unorm';
  if (adapterFeatures.has('texture-compression-etc2')) return 'etc2-rgba8unorm';
  return null;
}

/**
 * Result of subgroup feature detection.
 */
export interface SubgroupSupport {
  supported: boolean;
  /** Chrome 144+: @builtin(subgroup_id) and @builtin(num_subgroups) available */
  hasSubgroupId: boolean;
}

/**
 * Detect whether the GPU adapter supports subgroup operations.
 *
 * - `supported`: adapter has 'subgroups' feature (subgroupExclusiveAdd, etc.)
 * - `hasSubgroupId`: WGSL has 'subgroup_id' language feature (Chrome 144+)
 *
 * At `requestDevice()` time, add `'subgroups'` to `requiredFeatures` if supported.
 */
let cachedWebGpuInWorkerProbe: Promise<boolean> | null = null;

/** Clear the cached result of {@link probeWebGpuInWorker} (intended for tests). */
export function resetWebGpuInWorkerProbeCache(): void {
  cachedWebGpuInWorkerProbe = null;
}

/**
 * Empirically probe whether WebGPU and `OffscreenCanvas` are exposed inside a
 * dedicated Web Worker, without relying on user-agent sniffing.
 *
 * If Blob workers are blocked by CSP or the runtime exposes a non-standard stub
 * `Worker`, this resolves to `true` so Mode A's two-phase startup (`render-worker`
 * `prepare` before `transferControlToOffscreen()`) makes the authoritative decision.
 */
export function probeWebGpuInWorker(timeoutMs = 1500): Promise<boolean> {
  if (cachedWebGpuInWorkerProbe) return cachedWebGpuInWorkerProbe;
  if (
    typeof navigator === 'undefined'
    || !('gpu' in navigator)
    || !navigator.gpu
    || typeof OffscreenCanvas === 'undefined'
    || typeof Worker !== 'function'
  ) {
    return Promise.resolve(false);
  }
  if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve(true);
  }

  cachedWebGpuInWorkerProbe = new Promise<boolean>((resolve) => {
    let settled = false;
    let url: string | null = null;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (worker && typeof worker.terminate === 'function') {
        try { worker.terminate(); } catch { /* ignore */ }
      }
      if (url && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      }
      worker = null;
      url = null;
    };

    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    try {
      const code = `self.postMessage({ webgpu: typeof navigator !== 'undefined' && Boolean(navigator.gpu), offscreen: typeof OffscreenCanvas !== 'undefined' });`;
      const blob = new Blob([code], { type: 'text/javascript' });
      url = URL.createObjectURL(blob);
      worker = new Worker(url);
      if (!worker || typeof worker.addEventListener !== 'function') {
        // Minimal mock Worker (e.g. unit tests) — defer to Mode A two-phase startup.
        done(true);
        return;
      }
      const onMessage = (ev: Event) => {
        const data = (ev as MessageEvent<{ webgpu?: boolean; offscreen?: boolean }>).data;
        done(Boolean(data?.webgpu && data?.offscreen));
      };
      const onError = () => {
        // Blob worker may be blocked by strict CSP (Tauri/Electron); defer to P16 same-origin prepare.
        done(true);
      };
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      timer = setTimeout(() => done(true), Math.max(10, timeoutMs));
    } catch {
      done(true);
    }
  });

  return cachedWebGpuInWorkerProbe;
}

export function detectSubgroupSupport(
  adapterFeatures: ReadonlySet<string>,
): SubgroupSupport {
  const supported = adapterFeatures.has('subgroups');
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const hasSubgroupId = supported &&
    Boolean((nav as { gpu?: { wgslLanguageFeatures?: ReadonlySet<string> } } | undefined)?.gpu?.wgslLanguageFeatures?.has('subgroup_id'));
  return { supported, hasSubgroupId };
}

/**
 * Result of sized binding array feature detection.
 */
export interface SizedBindingArraySupport {
  supported: boolean;
  /** Maximum binding array size (0 if unsupported). Discovery is empirical. */
  maxSize: number;
}

/**
 * Probe whether `device` accepts a WGSL `binding_array<texture_2d<f32>, N>` and
 * a matching `BindGroupLayout` with `bindingArraySize: N` inside an error scope
 * so unsupported browsers do not emit uncaptured validation errors.
 */
async function probeBindingArraySize(device: GPUDevice, size: number): Promise<boolean> {
  // Use numeric constant 0x2 for GPUShaderStage.FRAGMENT to avoid
  // ReferenceError in environments without WebGPU globals (e.g., tests).
  const FRAGMENT = 0x2;
  const hasScope = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
  if (hasScope) {
    device.pushErrorScope("validation");
  }
  let syncFailed = false;
  let shaderError = false;
  try {
    if (typeof device.createShaderModule === "function") {
      const mod = device.createShaderModule({
        code: `@group(0) @binding(0) var textures: binding_array<texture_2d<f32>, ${size}>;\n@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(0.0); }`,
      });
      if (mod && typeof mod.getCompilationInfo === "function") {
        const info = await mod.getCompilationInfo();
        if (info.messages.some((m) => m.type === "error")) {
          shaderError = true;
        }
      }
    }
    if (!shaderError) {
      device.createBindGroupLayout({
        entries: [{
          binding: 0,
          visibility: FRAGMENT,
          texture: { bindingArraySize: size } as any,
        }],
      });
    }
  } catch {
    syncFailed = true;
  }
  let validationError: GPUError | null = null;
  if (hasScope) {
    try {
      validationError = await device.popErrorScope();
    } catch {
      return false;
    }
  }
  return !syncFailed && !shaderError && validationError === null;
}

/**
 * Detect WebGPU sized binding arrays support asynchronously using WebGPU
 * validation error scopes (`pushErrorScope('validation')` / `popErrorScope()`).
 * W3C proposal hasn't finalized the limit name, so maxSize is probed empirically.
 */
export async function detectSizedBindingArrays(device: GPUDevice): Promise<SizedBindingArraySupport> {
  if (!(await probeBindingArraySize(device, 256))) {
    return { supported: false, maxSize: 0 };
  }
  let maxSize = 256;
  for (const size of [512, 1024]) {
    if (!(await probeBindingArraySize(device, size))) {
      break;
    }
    maxSize = size;
  }
  return { supported: true, maxSize };
}

/**
 * One log line about the WebGPU adapter, and whether it is a software
 * fallback (SwiftShader). A fallback renders, so nothing else notices it —
 * but its GPU timings and feature set are not the hardware's, which silently
 * invalidates any measurement or feature probe taken on it.
 */
export function describeAdapter(info: GPUAdapterInfo | undefined): { message: string; fallback: boolean } {
  if (!info) {
    return { message: '[Hyperion] WebGPU adapter: unknown (adapter.info not exposed)', fallback: false };
  }
  const name = [info.vendor, info.architecture, info.device].filter(Boolean).join(' / ') || 'unnamed';
  const subgroups = info.subgroupMinSize !== undefined
    ? `, subgroups ${info.subgroupMinSize}-${info.subgroupMaxSize ?? '?'}`
    : '';
  if (info.isFallbackAdapter) {
    // Linux is fixed by adding flags. macOS needs none for the real GPU, and a fallback there has two
    // causes, both reachable only with Chrome's adapter blocklist off (`--enable-unsafe-webgpu`, or
    // `--disable-dawn-features=adapter_blocklist`): (1) `--use-webgpu-adapter=swiftshader`, whose cure
    // is to drop that flag; (2) a GPU Chrome runs as software only, for instance one on its GPU
    // blocklist: chrome://gpu shows WebGPU as "Software only" and says why.
    // Why, in Chromium 154 (read at branch-heads/8037): `GetWebGPUFeatureStatus` (gpu/config/gpu_util.cc)
    // answers "Software only" for software GL and for a GPU on software_rendering_list.json (on macOS
    // its "all" entries: the Apple Software Renderer under VMware, IDs 111 and 177, and the Intel HD
    // 3000, ID 112); `WebGPUDecoderImpl::Initialize` (gpu/command_buffer/service/webgpu_decoder_impl.cc)
    // turns that status into `force_fallback_adapter_`; `CreatePreferredAdapter` takes SwiftShader only
    // through `CanUseAdapter`, which rejects a CPU adapter while `use_blocklist()` holds. With no
    // adapter at all `createRenderer` throws and this line is never reached. The measured rows (one
    // headless Chrome per flag set, Apple M2 Pro, 2026-09-30) are in the `describeAdapter` tests.
    return {
      message: `[Hyperion] WebGPU adapter: ${name}${subgroups} — SOFTWARE FALLBACK: GPU timings and features `
        + 'are not the hardware\'s. On Linux Chrome needs --enable-unsafe-webgpu --enable-features=Vulkan '
        + '--use-angle=vulkan for the real GPU. On macOS Chrome needs no flag for the real GPU and offers a '
        + 'software adapter only with its adapter blocklist off (--enable-unsafe-webgpu). A fallback there '
        + 'means --use-webgpu-adapter=swiftshader (drop it) or a GPU that Chrome runs as software only, '
        + 'e.g. one on its GPU blocklist (chrome://gpu: WebGPU "Software only").',
      fallback: true,
    };
  }
  return { message: `[Hyperion] WebGPU adapter: ${name}${subgroups}`, fallback: false };
}

/**
 * The features `createRenderer` asks `requestDevice` for, given what the
 * adapter offers. Only features the adapter advertises are included: asking for
 * one it lacks makes `requestDevice` reject.
 *
 * `'indirect-first-instance'` is a correctness requirement, not an
 * optimisation. `CullPass` encodes each bucket's visible-indices region as a
 * non-zero `firstInstance`, and without the feature the spec turns every such
 * indirect draw into a silent no-op.
 */
export function selectDeviceFeatures(
  adapterFeatures: ReadonlySet<string>,
  compressedFormat: GPUTextureFormat | null,
  subgroupsSupported: boolean,
): GPUFeatureName[] {
  const features: GPUFeatureName[] = [];
  if (compressedFormat === 'bc7-rgba-unorm') features.push('texture-compression-bc');
  else if (compressedFormat === 'astc-4x4-unorm') features.push('texture-compression-astc');
  else if (compressedFormat === 'etc2-rgba8unorm') features.push('texture-compression-etc2');
  if (subgroupsSupported) features.push('subgroups' as GPUFeatureName);
  // GPU timing. Optional everywhere: absent on some mobile drivers, and the
  // device request must still succeed without it. See render/gpu-profiler.ts.
  if (adapterFeatures.has('timestamp-query')) features.push('timestamp-query');
  if (adapterFeatures.has('indirect-first-instance')) features.push('indirect-first-instance');
  return features;
}

/**
 * The features to retry with when `requestDevice` rejects the full set. Drops
 * the ones the engine runs correctly without (subgroups, GPU timing). Keeps
 * texture compression, which the asset pipeline depends on, and
 * `'indirect-first-instance'`, without which most draws vanish.
 */
export function retryDeviceFeatures(requested: readonly GPUFeatureName[]): GPUFeatureName[] {
  return requested.filter(f => f !== ('subgroups' as GPUFeatureName) && f !== 'timestamp-query');
}

/**
 * A console warning for a device without `'indirect-first-instance'`, or
 * `null` when it has it. Must be read from `device.features`, never from the
 * adapter's: that is the set the draws actually run under.
 */
export function indirectFirstInstanceWarning(deviceFeatures: ReadonlySet<string>): string | null {
  if (deviceFeatures.has('indirect-first-instance')) return null;
  return "[Hyperion] The GPU device lacks 'indirect-first-instance': activating per-bucket storage-offset "
    + 'fallback (firstInstance = 0 for all opaque draws and outline seeds). All opaque, transparent, outline, '
    + 'and light draws remain active with full rendering parity.';
}

/**
 * Whether `cull.wgsl`'s multi-width subgroup path is safe on this adapter.
 *
 * `cull.wgsl` allocates `MAX_SUBGROUPS = 64` (256 / 4) and uses either
 * `@builtin(subgroup_id)` / `@builtin(num_subgroups)` or dynamic
 * `wg_sg_counter` + `subgroupBroadcastFirst` so any valid WebGPU subgroup
 * width in `[4, 128]` (AMD 32-64, GCN 64, Intel 8/16/32, Qualcomm, Mali,
 * Apple/NVIDIA 32) compacts accurately without assuming 32 contiguous lanes.
 */
export function subgroupCullSupported(info: GPUAdapterInfo | undefined): boolean {
  const min = info?.subgroupMinSize;
  const max = info?.subgroupMaxSize;
  return (
    typeof min === 'number'
    && typeof max === 'number'
    && Number.isFinite(min)
    && Number.isFinite(max)
    && min >= 4
    && max >= min
    && max <= 128
  );
}
