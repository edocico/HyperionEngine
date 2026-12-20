import { describe, it, expect, vi } from "vitest";
import {
  detectCapabilities,
  probeWebGpuInWorker,
  resetWebGpuInWorkerProbeCache,
  selectExecutionMode,
  ExecutionMode,
  detectCompressedFormat,
  detectSubgroupSupport,
  detectSizedBindingArrays,
  describeAdapter,
  selectDeviceFeatures,
  retryDeviceFeatures,
  indirectFirstInstanceWarning,
  subgroupCullSupported,
  type Capabilities,
} from "./capabilities";

function makeCaps(overrides: Partial<Capabilities> = {}): Capabilities {
  return {
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    offscreenCanvas: true,
    webgpu: true,
    webgpuInWorker: true,
    ...overrides,
  };
}

describe("selectExecutionMode", () => {
  it("selects Mode A (FullIsolation) when all capabilities are available", () => {
    expect(selectExecutionMode(makeCaps())).toBe(ExecutionMode.FullIsolation);
  });

  it("selects Mode B when WebGPU in Worker is unavailable", () => {
    expect(
      selectExecutionMode(makeCaps({ webgpuInWorker: false }))
    ).toBe(ExecutionMode.PartialIsolation);
  });

  it("selects Mode B when OffscreenCanvas is unavailable", () => {
    expect(
      selectExecutionMode(makeCaps({ offscreenCanvas: false }))
    ).toBe(ExecutionMode.PartialIsolation);
  });

  it("selects Mode C when SharedArrayBuffer is unavailable", () => {
    expect(
      selectExecutionMode(makeCaps({ sharedArrayBuffer: false }))
    ).toBe(ExecutionMode.SingleThread);
  });

  it("selects Mode C when no WebGPU", () => {
    expect(
      selectExecutionMode(makeCaps({ webgpu: false, sharedArrayBuffer: false }))
    ).toBe(ExecutionMode.SingleThread);
  });
});

describe("detectCompressedFormat", () => {
  it("returns bc7-rgba-unorm when texture-compression-bc is available", () => {
    const features = new Set(['texture-compression-bc']);
    expect(detectCompressedFormat(features)).toBe('bc7-rgba-unorm');
  });

  it("returns astc-4x4-unorm when only texture-compression-astc is available", () => {
    const features = new Set(['texture-compression-astc']);
    expect(detectCompressedFormat(features)).toBe('astc-4x4-unorm');
  });

  it("prefers BC7 over ASTC when both are available", () => {
    const features = new Set(['texture-compression-bc', 'texture-compression-astc']);
    expect(detectCompressedFormat(features)).toBe('bc7-rgba-unorm');
  });

  it("returns etc2-rgba8unorm when only texture-compression-etc2 is available", () => {
    const features = new Set(['texture-compression-etc2']);
    expect(detectCompressedFormat(features)).toBe('etc2-rgba8unorm');
  });

  it("prefers ASTC over ETC2 when both are available without BC", () => {
    const features = new Set(['texture-compression-astc', 'texture-compression-etc2']);
    expect(detectCompressedFormat(features)).toBe('astc-4x4-unorm');
  });

  it("requests texture-compression-etc2 in selectDeviceFeatures when etc2 is chosen", () => {
    const features = selectDeviceFeatures(new Set(['texture-compression-etc2']), 'etc2-rgba8unorm', false);
    expect(features).toContain('texture-compression-etc2');
  });

  it("returns null when neither is available", () => {
    const features = new Set<string>();
    expect(detectCompressedFormat(features)).toBeNull();
  });
});

describe("detectSubgroupSupport", () => {
  it("returns supported=false when feature not present", () => {
    const features = new Set<string>();
    const result = detectSubgroupSupport(features);
    expect(result.supported).toBe(false);
    expect(result.hasSubgroupId).toBe(false);
  });

  it("returns supported=true when subgroups feature present", () => {
    const features = new Set<string>(["subgroups"]);
    const result = detectSubgroupSupport(features);
    expect(result.supported).toBe(true);
    expect(result.hasSubgroupId).toBe(false);
  });

  it("returns supported=false for subgroups-f16-only (not what we need)", () => {
    const features = new Set<string>(["subgroups-f16"]);
    const result = detectSubgroupSupport(features);
    expect(result.supported).toBe(false);
    expect(result.hasSubgroupId).toBe(false);
  });
});

describe("detectSubgroupSupport v2 (subgroup_id builtins)", () => {
  it("returns hasSubgroupId=false when wgslLanguageFeatures not available", () => {
    const features = new Set<string>(["subgroups"]);
    const result = detectSubgroupSupport(features);
    expect(result.supported).toBe(true);
    expect(result.hasSubgroupId).toBe(false);
  });

  it("returns hasSubgroupId=true when subgroup_id in wgslLanguageFeatures", () => {
    vi.stubGlobal('navigator', {
      gpu: { wgslLanguageFeatures: new Set(["subgroup_id"]) },
    });
    try {
      const features = new Set<string>(["subgroups"]);
      const result = detectSubgroupSupport(features);
      expect(result.supported).toBe(true);
      expect(result.hasSubgroupId).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles stubbing navigator from undefined (Node 20 compatibility)", () => {
    try {
      vi.stubGlobal('navigator', undefined);
      expect(detectSubgroupSupport(new Set<string>(["subgroups"])).hasSubgroupId).toBe(false);
      vi.stubGlobal('navigator', {
        gpu: { wgslLanguageFeatures: new Set(["subgroup_id"]) },
      });
      const result = detectSubgroupSupport(new Set<string>(["subgroups"]));
      expect(result.supported).toBe(true);
      expect(result.hasSubgroupId).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns hasSubgroupId=false when subgroups not supported", () => {
    const features = new Set<string>();
    const result = detectSubgroupSupport(features);
    expect(result.supported).toBe(false);
    expect(result.hasSubgroupId).toBe(false);
  });
});

describe("detectSizedBindingArrays", () => {
  it("returns supported=false and maxSize=0 when createBindGroupLayout throws synchronously", async () => {
    const mockDevice = {
      features: new Set(),
      createBindGroupLayout: () => { throw new Error("not supported"); },
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(false);
    expect(result.maxSize).toBe(0);
  });

  it("returns supported=false and catches validation errors via pushErrorScope/popErrorScope", async () => {
    const pushErrorScope = vi.fn();
    const popErrorScope = vi.fn(async () => ({ message: "bindingArraySize not supported" } as GPUError));
    const mockDevice = {
      features: new Set(),
      pushErrorScope,
      popErrorScope,
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [] }),
      })),
      createBindGroupLayout: vi.fn(() => ({})),
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(false);
    expect(result.maxSize).toBe(0);
    expect(pushErrorScope).toHaveBeenCalledWith("validation");
    expect(popErrorScope).toHaveBeenCalledTimes(1);
  });

  it("returns supported=false when WGSL shader compilation reports an error", async () => {
    const popErrorScope = vi.fn(async () => null);
    const mockDevice = {
      features: new Set(),
      pushErrorScope: vi.fn(),
      popErrorScope,
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [{ type: "error", message: "unknown binding_array" }] }),
      })),
      createBindGroupLayout: vi.fn(() => ({})),
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(false);
    expect(result.maxSize).toBe(0);
    expect(popErrorScope).toHaveBeenCalledTimes(1);
  });

  it("returns supported=true when shader compilation and layout creation succeed cleanly", async () => {
    const mockLayout = {};
    const mockDevice = {
      features: new Set(),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [] }),
      })),
      createBindGroupLayout: () => mockLayout,
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(true);
    expect(result.maxSize).toBeGreaterThanOrEqual(256);
  });

  it("probes maxSize up to 1024", async () => {
    let callCount = 0;
    const mockDevice = {
      features: new Set(),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [] }),
      })),
      createBindGroupLayout: () => {
        callCount++;
        return {};
      },
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(true);
    expect(result.maxSize).toBe(1024);
    // Initial probe (256) + 2 size probes (512, 1024) = 3 calls
    expect(callCount).toBe(3);
  });

  it("stops probing at first failure (sync throw or validation error)", async () => {
    let callCount = 0;
    const mockDevice = {
      features: new Set(),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [] }),
      })),
      createBindGroupLayout: () => {
        callCount++;
        if (callCount > 1) throw new Error("too large");
        return {};
      },
    } as unknown as GPUDevice;
    const result = await detectSizedBindingArrays(mockDevice);
    expect(result.supported).toBe(true);
    expect(result.maxSize).toBe(256);
  });
});

describe("describeAdapter", () => {
  function info(overrides: Partial<GPUAdapterInfo>): GPUAdapterInfo {
    return {
      vendor: "", architecture: "", device: "", description: "",
      isFallbackAdapter: false, ...overrides,
    } as GPUAdapterInfo;
  }

  it("names the adapter and its subgroup sizes", () => {
    const d = describeAdapter(info({
      vendor: "nvidia", architecture: "lovelace", subgroupMinSize: 32, subgroupMaxSize: 32,
    }));
    expect(d.fallback).toBe(false);
    expect(d.message).toMatch(/nvidia \/ lovelace.*subgroups 32-32/);
  });

  it("flags a software fallback adapter: its timings and features are not the hardware's", () => {
    // Chrome on Linux with only --enable-unsafe-webgpu hands out SwiftShader,
    // and the engine used to accept it without a word.
    const d = describeAdapter(info({ vendor: "google", architecture: "swiftshader", isFallbackAdapter: true }));
    expect(d.fallback).toBe(true);
    expect(d.message).toMatch(/software fallback/i);
  });

  it("says what a fallback means on each platform: Linux needs flags, macOS needs none", () => {
    // Measured on Chrome 154.0.8037.58 / Apple M2 Pro (2026-09-30): one headless
    // instance per row, a fresh profile each, asking for the default adapter;
    // chrome://gpu's WebGPU status in brackets.
    //   no flags, or --enable-unsafe-webgpu alone     -> Metal, not a fallback [Hardware accelerated]
    //   --use-webgpu-adapter=swiftshader              -> NO adapter [Hardware accelerated]
    //     + --enable-unsafe-webgpu                    -> SwiftShader, a fallback [Hardware accelerated]
    //   --gpu-blocklist-test-group=1 (*)              -> NO adapter [Software only]
    //     + --enable-unsafe-webgpu                    -> SwiftShader, a fallback [Software only]
    //     + --ignore-gpu-blocklist instead            -> Metal, not a fallback [Hardware accelerated]
    //   --use-angle=swiftshader                       -> NO adapter [Software only]
    //     + --enable-unsafe-webgpu                    -> SwiftShader, a fallback [Software only]
    //   --disable-gpu, --use-gl=disabled (+/- unsafe) -> NO adapter [Disabled]
    // (*) Entry 152 of software_rendering_list.json, a test entry (test_group 1) that blocks
    // WebGPU through the same path as a real entry: what a GPU on the blocklist gets.
    // In the three "+ --enable-unsafe-webgpu" rows that end in SwiftShader,
    // --disable-dawn-features=adapter_blocklist gave the same result.
    // So on the Mac a fallback is SwiftShader, which Chrome hands out only with its
    // adapter blocklist off, and it has two causes:
    //   1. --use-webgpu-adapter=swiftshader: the cure is to DROP that flag, the
    //      opposite of Linux;
    //   2. a GPU Chrome runs as software only, e.g. one on its GPU blocklist: no
    //      flag of the reader's to drop (without --enable-unsafe-webgpu there is no
    //      adapter at all), chrome://gpu says why.
    const d = describeAdapter(info({ vendor: "google", architecture: "swiftshader", isFallbackAdapter: true }));
    expect(d.fallback).toBe(true);
    // Linux: the flags that hand Chrome the real GPU (all the message named before).
    for (const flag of ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=vulkan"]) {
      expect(d.message).toContain(flag);
    }
    // macOS: no flag needed for the real GPU, and a software adapter only with the
    // adapter blocklist off.
    expect(d.message).toMatch(/macOS[^.]*no flag/i);
    const mac = d.message.slice(d.message.indexOf("macOS"));
    expect(mac).toContain("--enable-unsafe-webgpu");
    // Cause 1, with the flag to drop named: two flags are in the sentence, so
    // "drop that flag" left the reader to guess which.
    expect(mac).toContain("--use-webgpu-adapter=swiftshader (drop it)");
    expect(mac).not.toContain("drop that flag");
    // Cause 2: a GPU on Chrome's blocklist, as chrome://gpu reports it. "GPU
    // blocklist", not just "blocklist": the adapter blocklist named above would
    // satisfy the latter on its own.
    expect(mac).toContain("GPU blocklist");
    expect(mac).toContain("chrome://gpu");
    expect(mac).toContain("Software only");
  });

  it("keeps the platform hints off a hardware adapter's line", () => {
    // Stock Chrome's line on the M2 (docs/plans/assets/2026-09-29-mac-m2/README.md,
    // M7, "Server stock": no device id; the gpu server's line, in the header table,
    // adds / 0x0000).
    const d = describeAdapter(info({
      vendor: "apple", architecture: "metal-3", subgroupMinSize: 32, subgroupMaxSize: 32,
    }));
    expect(d.fallback).toBe(false);
    expect(d.message).toBe("[Hyperion] WebGPU adapter: apple / metal-3, subgroups 32-32");
  });

  it("an adapter without info is unknown, not assumed to be hardware or fallback", () => {
    const d = describeAdapter(undefined);
    expect(d.fallback).toBe(false);
    expect(d.message).toMatch(/unknown/);
  });
});

// cull-pass.ts gives every bucket but 0 a non-zero firstInstance (the offset of
// its region in visible-indices). That is 11 of ForwardPass's 12 opaque indirect
// draws, 23 of OccluderSeedStage's 24 per SDF set, plus 1 of SelectionSeedPass's
// 2 when outlines are on. Without the 'indirect-first-instance' feature the spec
// turns each of those draws into a no-op, with no validation error. Measured on
// an RTX 4060: 0 pixels without the feature, drawn with it. Only bucket 0
// (opaque tier-0 quads) survives among them. Transparent entities (the uber draw
// of transparent-args, phase 5b) and lights (one direct draw per light group,
// round step 7) draw from firstInstance 0, so they no longer need it.
describe("selectDeviceFeatures", () => {
  it("requests indirect-first-instance whenever the adapter offers it", () => {
    const features = selectDeviceFeatures(new Set(["indirect-first-instance"]), null, false);
    expect(features).toContain("indirect-first-instance");
  });

  it("does not request indirect-first-instance from an adapter without it", () => {
    expect(selectDeviceFeatures(new Set(), null, false)).not.toContain("indirect-first-instance");
  });

  it("keeps requesting what it already did: compression, subgroups, timestamps", () => {
    const adapter = new Set(["texture-compression-bc", "subgroups", "timestamp-query"]);
    expect(selectDeviceFeatures(adapter, "bc7-rgba-unorm", true)).toEqual(
      expect.arrayContaining(["texture-compression-bc", "subgroups", "timestamp-query"]),
    );
    expect(selectDeviceFeatures(new Set(["texture-compression-astc"]), "astc-4x4-unorm", false))
      .toEqual(["texture-compression-astc"]);
  });
});

describe("retryDeviceFeatures", () => {
  it("drops only the features the engine runs without, and keeps indirect-first-instance", () => {
    // Dropping it on the retry would turn a rejected feature request into a
    // canvas that draws only quads, with nothing in the console to say why.
    const retry = retryDeviceFeatures(
      ["texture-compression-bc", "subgroups", "timestamp-query", "indirect-first-instance"] as GPUFeatureName[],
    );
    expect(retry).toEqual(["texture-compression-bc", "indirect-first-instance"]);
  });
});

describe("indirectFirstInstanceWarning", () => {
  it("is silent on a device that has the feature", () => {
    expect(indirectFirstInstanceWarning(new Set(["indirect-first-instance"]))).toBeNull();
  });

  it("warns on a device without it, naming the feature and describing the active storage-offset fallback", () => {
    const warning = indirectFirstInstanceWarning(new Set());
    expect(warning).toContain("indirect-first-instance");
    expect(warning).toMatch(/storage-offset|per-bucket/i);
    expect(warning).toMatch(/firstInstance\s*=\s*0/i);
    expect(warning).toMatch(/all opaque|full rendering/i);
  });
});

// cull.wgsl's subgroup path derives the subgroup index as `lid / SUBGROUP_SIZE`
// with SUBGROUP_SIZE = 32. On hardware whose subgroups are not exactly 32
// lanes the per-bucket COUNTS stay right while the visible-indices get
// corrupted: some entities drawn twice, others missing, no error anywhere.
// Examples are AMD wave64 (RDNA reports 32-64), Intel (8-32), Qualcomm and
// Mali. The path first ran after 6331b5c made the cull pipeline valid.
describe("subgroupCullSupported (multi-width C11.2)", () => {
  const info = (min?: number, max?: number) => ({ subgroupMinSize: min, subgroupMaxSize: max }) as unknown as GPUAdapterInfo;

  it("allows the subgroup cull path across all valid WebGPU subgroup widths (4..128)", () => {
    expect(subgroupCullSupported(info(32, 32))).toBe(true);   // NVIDIA, Apple
    expect(subgroupCullSupported(info(32, 64))).toBe(true);   // AMD RDNA
    expect(subgroupCullSupported(info(64, 64))).toBe(true);   // AMD GCN, Qualcomm
    expect(subgroupCullSupported(info(8, 32))).toBe(true);    // Intel
    expect(subgroupCullSupported(info(8, 16))).toBe(true);    // Intel SIMD8/16
    expect(subgroupCullSupported(info(16, 16))).toBe(true);   // Mali Valhall
    expect(subgroupCullSupported(info(4, 16))).toBe(true);    // Mali Bifrost
    expect(subgroupCullSupported(info(64, 128))).toBe(true);  // max spec bound
  });

  it("refuses invalid or out-of-range subgroup reports", () => {
    expect(subgroupCullSupported(info(2, 32))).toBe(false);
    expect(subgroupCullSupported(info(32, 256))).toBe(false);
    expect(subgroupCullSupported(info(64, 32))).toBe(false);
    expect(subgroupCullSupported(undefined)).toBe(false);
    expect(subgroupCullSupported(info())).toBe(false);
  });
});

describe("detectCapabilities & probeWebGpuInWorker (no UA sniff, C11.2)", () => {
  const restore = () => {
    resetWebGpuInWorkerProbeCache();
    vi.unstubAllGlobals();
  };

  it("enables webgpuInWorker capability on Safari / WKWebView / Firefox without UA sniffing", () => {
    try {
      vi.stubGlobal('crossOriginIsolated', true);
      vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
      vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
      vi.stubGlobal('Worker', class Worker {});
      for (const ua of [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', // Tauri WKWebView
        'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      ]) {
        vi.stubGlobal('navigator', { userAgent: ua, gpu: { requestAdapter: async () => null } });
        const caps = detectCapabilities();
        expect(caps.webgpuInWorker, ua).toBe(true);
        expect(selectExecutionMode(caps), ua).toBe(ExecutionMode.FullIsolation);
      }
    } finally {
      restore();
    }
  });

  it("returns false in SSR/headless when navigator.gpu, OffscreenCanvas, or Worker is absent", async () => {
    try {
      vi.stubGlobal('navigator', undefined);
      expect(await probeWebGpuInWorker()).toBe(false);
      resetWebGpuInWorkerProbeCache();
      vi.stubGlobal('navigator', { gpu: {} });
      vi.stubGlobal('OffscreenCanvas', undefined);
      expect(await probeWebGpuInWorker()).toBe(false);
    } finally {
      restore();
    }
  });

  it("probes real worker message and caches the result", async () => {
    try {
      let workerCount = 0;
      const terminate = vi.fn();
      const revokeObjectURL = vi.fn();
      vi.stubGlobal('navigator', { gpu: {} });
      vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
      vi.stubGlobal('Blob', Blob);
      vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:probe'), revokeObjectURL });
      vi.stubGlobal('Worker', class MockWorker {
        private listeners = new Map<string, Array<(ev: unknown) => void>>();
        constructor() {
          workerCount++;
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: { webgpu: false, offscreen: true } });
            }
          });
        }
        addEventListener(type: string, fn: (ev: unknown) => void) {
          this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
        }
        removeEventListener(type: string, fn: (ev: unknown) => void) {
          this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
        }
        terminate = terminate;
      });
      expect(await probeWebGpuInWorker(200)).toBe(false);
      expect(await probeWebGpuInWorker(200)).toBe(false);
      expect(workerCount).toBe(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:probe');
    } finally {
      restore();
    }
  });

  it("defers gracefully (returns true) on CSP SecurityError or stub Worker without addEventListener", async () => {
    try {
      vi.stubGlobal('navigator', { gpu: {} });
      vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
      vi.stubGlobal('Blob', Blob);
      vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:probe'), revokeObjectURL: vi.fn() });
      vi.stubGlobal('Worker', class StubWorker {});
      expect(await probeWebGpuInWorker(200)).toBe(true);

      resetWebGpuInWorkerProbeCache();
      vi.stubGlobal('Worker', class CspWorker {
        constructor() { throw new Error('CSP blocked blob worker'); }
      });
      expect(await probeWebGpuInWorker(200)).toBe(true);
    } finally {
      restore();
    }
  });
});
