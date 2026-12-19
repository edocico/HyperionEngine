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

  // WebGPU in Workers: we can't definitively test this from Main Thread.
  // Use a known-good heuristic: Chrome/Edge support it, Firefox does not yet.
  const ua = nav?.userAgent ?? "";
  const isChromium = /Chrome\//.test(ua) && !/Edg\//.test(ua);
  const isEdge = /Edg\//.test(ua);
  const webgpuInWorker = webgpu && offscreenCanvas && (isChromium || isEdge);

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
export function detectSubgroupSupport(
  adapterFeatures: ReadonlySet<string>,
): SubgroupSupport {
  const supported = adapterFeatures.has('subgroups');
  const hasSubgroupId = supported &&
    !!(navigator as any).gpu?.wgslLanguageFeatures?.has('subgroup_id');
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
  return "[Hyperion] The GPU device lacks 'indirect-first-instance': indirect draws with a non-zero "
    + 'firstInstance are no-ops, so only opaque quads on texture tier 0 (untextured ones included) render among '
    + 'the opaque entities, and only they cast shadows or get an outline. Lights and transparent entities still draw.';
}

/**
 * Whether `cull.wgsl`'s subgroup path is correct on this adapter: only when
 * every subgroup is exactly 32 lanes.
 *
 * The shader derives the subgroup index as `lid / SUBGROUP_SIZE` with a fixed
 * SUBGROUP_SIZE of 32. With any other width, the per-bucket counts stay right
 * but the visible indices are scattered to the wrong slots: some entities are
 * drawn twice, others go missing, and nothing reports an error. An adapter
 * that does not state its range is refused. The atomic path is correct
 * everywhere, and at 50% visibility it was measured faster anyway.
 */
export function subgroupCullSupported(info: GPUAdapterInfo | undefined): boolean {
  return info?.subgroupMinSize === 32 && info?.subgroupMaxSize === 32;
}
