// ts/src/demo/c11-checks.ts — 3 live GPU checks for Milestone C11:
// 1. Per-bucket storage-offset fallback without 'indirect-first-instance' (multi-bucket + outline)
// 2. Multi-width cull.wgsl subgroups (subgroup_id + wg_sg_counter + atomic) vs CPU reference
// 3. Real webgpuInWorker feature detection (no UA sniff) + WebGpuUnavailableError / headless contract
import { Hyperion } from '../hyperion';
import { createRenderer, type AcquiredWebGpuDevice } from '../renderer';
import { TOTAL_DRAW_BUCKETS, OPAQUE_DRAW_BUCKETS, prepareShaderSource } from '../render/passes/cull-pass';
import { detectCapabilities, detectSubgroupSupport, probeWebGpuInWorker, subgroupCullSupported } from '../capabilities';
import { WebGpuUnavailableError } from '../types';
import { RENDER_META_TRANSPARENT_BIT } from '../protocol.generated';
import cullShaderSource from '../shaders/cull.wgsl?raw';
import type { GPURenderState } from '../worker-bridge';
import type { TestReporter } from './types';
import { fmt } from './probe-checks';

const activeCanvases = new Set<HTMLCanvasElement>();
const activeDevices = new Set<GPUDevice>();

function createHiddenCanvas(size = 128): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  c.style.position = 'fixed';
  c.style.left = '-9999px';
  c.style.top = '-9999px';
  c.style.pointerEvents = 'none';
  document.body?.appendChild(c);
  activeCanvases.add(c);
  return c;
}

function makeOrtho(left: number, right: number, bottom: number, top: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = 2 / (right - left);
  m[5] = 2 / (top - bottom);
  m[10] = -1;
  m[12] = -(right + left) / (right - left);
  m[13] = -(top + bottom) / (top - bottom);
  m[15] = 1;
  return m;
}

function writeQuad(
  state: {
    transforms: Float32Array;
    bounds: Float32Array;
    renderMeta: Uint32Array;
    texIndices: Uint32Array;
    primParams: Float32Array;
    entityIds: Uint32Array;
  },
  slot: number,
  entityId: number,
  x: number,
  y: number,
  scaleX: number,
  scaleY: number,
  r: number,
  g: number,
  b: number,
  texIndex: number,
  primType = 0,
): void {
  const t = slot * 16;
  state.transforms[t + 0] = scaleX;
  state.transforms[t + 5] = scaleY;
  state.transforms[t + 10] = 1;
  state.transforms[t + 12] = x;
  state.transforms[t + 13] = y;
  state.transforms[t + 15] = 1;

  const bo = slot * 4;
  state.bounds[bo + 0] = x;
  state.bounds[bo + 1] = y;
  state.bounds[bo + 2] = 0;
  state.bounds[bo + 3] = Math.hypot(scaleX, scaleY);

  state.renderMeta[slot * 2 + 0] = 0;
  state.renderMeta[slot * 2 + 1] = primType;
  state.texIndices[slot] = texIndex;

  const p = slot * 8;
  if (primType === 1) {
    // Line (type 1): [startX, startY, endX, endY, width, dashLen, gapLen, flags]
    state.primParams[p + 0] = -0.5;
    state.primParams[p + 1] = 0;
    state.primParams[p + 2] = 0.5;
    state.primParams[p + 3] = 0;
    state.primParams[p + 4] = 1.0;
    state.primParams[p + 5] = 0;
    state.primParams[p + 6] = 0;
    state.primParams[p + 7] = 0;
  } else {
    // Quad (type 0): [0..3] = uvRect, [4..7] = linear RGBA tint
    state.primParams[p + 0] = 0;
    state.primParams[p + 1] = 0;
    state.primParams[p + 2] = 1;
    state.primParams[p + 3] = 1;
    state.primParams[p + 4] = r;
    state.primParams[p + 5] = g;
    state.primParams[p + 6] = b;
    state.primParams[p + 7] = 1;
  }

  state.entityIds[slot] = entityId;
}

export async function runC11Checks(_engine: Hyperion, reporter: TestReporter): Promise<void> {
  // ── 1. Fallback senza indirect-first-instance (multi-bucket + outline) ──
  {
    const name = 'C11: Fallback senza indirect-first-instance (multi-bucket + outline)';
    let canvas: HTMLCanvasElement | null = null;
    let device: GPUDevice | null = null;
    let renderer: Awaited<ReturnType<typeof createRenderer>> | null = null;
    try {
      if (typeof navigator === 'undefined' || !navigator.gpu) {
        reporter.skip(name, 'navigator.gpu unavailable');
      } else {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
          reporter.skip(name, 'no WebGPU adapter');
        } else {
          device = await adapter.requestDevice({ requiredFeatures: [] });
          activeDevices.add(device);
          device.pushErrorScope('validation');
          canvas = createHiddenCanvas(128);

          const acquired: AcquiredWebGpuDevice = {
            adapter,
            device,
            compressedFormat: null,
            useSubgroups: false,
            hasSubgroupId: false,
            timestampSupported: false,
            indirectFirstInstanceSupported: false,
            storageOffsetAlignmentBytes: Math.max(256, device.limits?.minStorageBufferOffsetAlignment ?? 256),
          };

          renderer = await createRenderer(
            canvas,
            undefined,
            undefined,
            acquired,
            256,
            undefined,
            'opaque',
            [0.05, 0.05, 0.05, 1],
          );

          const count = 3;
          const transforms = new Float32Array(count * 16);
          const bounds = new Float32Array(count * 4);
          const renderMeta = new Uint32Array(count * 2);
          const texIndices = new Uint32Array(count);
          const primParams = new Float32Array(count * 8);
          const entityIds = new Uint32Array(count);

          const s = { transforms, bounds, renderMeta, texIndices, primParams, entityIds };
          // Bucket 0: Quad tier 0 (red) at (-3, 0)
          writeQuad(s, 0, 101, -3, 0, 1.8, 1.8, 1, 0, 0, 0, 0);
          // Bucket 1: Quad overflow/tier 1 (green) at (0, 0) — disappears without per-bucket offset!
          writeQuad(s, 1, 102, 0, 0, 1.8, 1.8, 0, 1, 0, 1 << 16, 0);
          // Bucket 2: Line tier 0 (blue) at (3, 0)
          writeQuad(s, 2, 103, 3, 0, 1.8, 1.8, 0, 0, 1, 0, 1);

          const state: GPURenderState = {
            entityCount: count,
            transforms,
            bounds,
            renderMeta,
            texIndices,
            primParams,
            entityIds,
            listenerX: 0,
            listenerY: 0,
            listenerZ: 0,
            tickCount: 1,
            dirtyCount: 0,
            dirtyRatio: 0,
            stagingData: null,
            dirtyIndices: null,
            ambientR: 0,
            ambientG: 0,
            ambientB: 0,
            ambientIntensity: 0,
            lightingBackend: 0,
            transparentCount: 0,
            entityIdsGeneration: 1,
          };

          const vp = makeOrtho(-5, 5, -5, 5);
          renderer.selectionManager.select(102);
          renderer.enableOutlines({ color: [1, 0.5, 0, 1], width: 4 });

          // Warm up graph swap for outlines
          for (let i = 0; i < 4; i++) {
            renderer.render(state, { viewProjection: vp }, 1 / 60, i === 0);
            await device.queue.onSubmittedWorkDone();
          }

          if (!renderer.debugProbe) {
            reporter.check(name, false, 'debugProbe unavailable in dev build');
          } else {
            const probePromise = renderer.debugProbe.pixels({
              target: 'swapchain',
              world: [[-3, 0], [0, 0], [3, 0], [0, 1.05]],
            });
            // First render requests TEXTURE_BINDING on swapchain; second serves probe
            renderer.render(state, { viewProjection: vp }, 1 / 60, false);
            await device.queue.onSubmittedWorkDone();
            renderer.render(state, { viewProjection: vp }, 1 / 60, false);
            await device.queue.onSubmittedWorkDone();
            const probe = await probePromise;
            const [b0, b1, b2, ring] = probe.values;

            const b0Ok = b0[0] > 0.7 && b0[1] < 0.2 && b0[2] < 0.2;
            const b1Ok = b1[1] > 0.7 && b1[0] < 0.2 && b1[2] < 0.2;
            const b2Ok = b2[0] > 0.7 && b2[1] > 0.7 && b2[2] > 0.7;
            const ringOk = ring[0] > 0.5 && ring[0] - ring[2] > 0.25;

            const valErr = await device.popErrorScope();
            const noErrors = valErr === null;
            reporter.check(
              name,
              b0Ok && b1Ok && b2Ok && ringOk && noErrors,
              `b0=${fmt(b0.slice(0, 3))} b1=${fmt(b1.slice(0, 3))} b2=${fmt(b2.slice(0, 3))} ring=${fmt(ring.slice(0, 3))} valErr=${valErr ? valErr.message : 'none'}`,
            );
          }
        }
      }
    } catch (err) {
      reporter.check(name, false, `threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (renderer) {
        try { renderer.destroy(); } catch { /* ignore */ }
      }
      if (device) {
        activeDevices.delete(device);
        try { device.destroy(); } catch { /* ignore */ }
      }
      if (canvas) {
        activeCanvases.delete(canvas);
        try { canvas.remove(); } catch { /* ignore */ }
      }
    }
  }

  // ── 2. cull.wgsl subgroups multi-width vs CPU reference ──────────────────
  {
    const name = 'C11: cull.wgsl subgroups multi-width (subgroup_id + wg_sg_counter + atomic)';
    let device: GPUDevice | null = null;
    try {
      if (typeof navigator === 'undefined' || !navigator.gpu) {
        reporter.skip(name, 'navigator.gpu unavailable');
      } else {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
          reporter.skip(name, 'no WebGPU adapter');
        } else {
          const sgSupport = detectSubgroupSupport(adapter.features);
          const canSubgroups = sgSupport.supported && subgroupCullSupported(adapter.info);
          const requiredFeatures: GPUFeatureName[] = canSubgroups ? ['subgroups' as GPUFeatureName] : [];
          device = await adapter.requestDevice({ requiredFeatures });
          activeDevices.add(device);

          const N = 320; // spans 2 workgroups (256 + 64)
          const capPerBucket = 512;
          const bounds = new Float32Array(N * 4);
          const renderMeta = new Uint32Array(N * 2);
          const texIndices = new Uint32Array(N);
          const expectedBuckets: Set<number>[] = Array.from({ length: TOTAL_DRAW_BUCKETS }, () => new Set<number>());

          for (let i = 0; i < N; i++) {
            // Every 7th entity is outside frustum to mix visible/culled threads inside subgroups
            const outOfFrustum = i % 7 === 0;
            bounds[i * 4 + 0] = outOfFrustum ? 999 : 0;
            bounds[i * 4 + 1] = 0;
            bounds[i * 4 + 2] = 0;
            bounds[i * 4 + 3] = 1;

            const primType = i % 6;
            const isTransp = i % 3 === 0;
            const isTier1 = i % 2 === 1;
            renderMeta[i * 2 + 1] = primType | (isTransp ? RENDER_META_TRANSPARENT_BIT : 0);
            texIndices[i] = isTier1 ? (1 << 16) : 0;

            if (!outOfFrustum) {
              const bk = (isTransp ? OPAQUE_DRAW_BUCKETS : 0) + primType * 2 + (isTier1 ? 1 : 0);
              expectedBuckets[bk].add(i);
            }
          }

          // Wide frustum planes (all normal points inside except x=999)
          const cullBufData = new ArrayBuffer(112);
          const cf = new Float32Array(cullBufData, 0, 24);
          cf.set([
            1, 0, 0, 10,   // left
            -1, 0, 0, 10,  // right
            0, 1, 0, 10,   // bottom
            0, -1, 0, 10,  // top
            0, 0, 1, 10,   // near
            0, 0, -1, 10,  // far
          ]);
          const cu = new Uint32Array(cullBufData, 96, 4);
          cu[0] = N;
          cu[1] = capPerBucket;

          const cullUniformBuf = device.createBuffer({
            size: 112,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(cullUniformBuf, 0, cullBufData);

          const boundsBuf = device.createBuffer({
            size: bounds.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(boundsBuf, 0, bounds);

          const metaBuf = device.createBuffer({
            size: renderMeta.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(metaBuf, 0, renderMeta);

          const texBuf = device.createBuffer({
            size: texIndices.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(texBuf, 0, texIndices);

          const visBytes = TOTAL_DRAW_BUCKETS * capPerBucket * 4;
          const visibleBuf = device.createBuffer({
            size: visBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
          });
          const argsBytes = TOTAL_DRAW_BUCKETS * 5 * 4;
          const argsBuf = device.createBuffer({
            size: argsBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
          });
          const visReadBuf = device.createBuffer({
            size: visBytes,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          const argsReadBuf = device.createBuffer({
            size: argsBytes,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });

          const variants: Array<{ label: string; useSubgroups: boolean; useSubgroupId: boolean }> = [
            { label: 'atomic', useSubgroups: false, useSubgroupId: false },
          ];
          if (canSubgroups) {
            variants.push({ label: 'wg_sg_counter', useSubgroups: true, useSubgroupId: false });
            if (sgSupport.hasSubgroupId) {
              variants.push({ label: 'subgroup_id', useSubgroups: true, useSubgroupId: true });
            }
          }

          const resetArgs = new Uint32Array(TOTAL_DRAW_BUCKETS * 5);
          for (let i = 0; i < TOTAL_DRAW_BUCKETS; i++) {
            resetArgs[i * 5 + 0] = 6;
            resetArgs[i * 5 + 4] = i * capPerBucket;
          }

          const variantReports: string[] = [];
          let allOk = true;
          for (const v of variants) {
            device.pushErrorScope('validation');
            const src = prepareShaderSource(cullShaderSource, v.useSubgroups, v.useSubgroupId);
            const mod = device.createShaderModule({ code: src });
            const pipeline = device.createComputePipeline({
              layout: 'auto',
              compute: {
                module: mod,
                entryPoint: 'cull_main',
                constants: {
                  USE_SUBGROUPS: v.useSubgroups ? 1 : 0,
                  SUBGROUP_SIZE: adapter.info?.subgroupMinSize ?? 32,
                  USE_SUBGROUP_ID: v.useSubgroupId ? 1 : 0,
                },
              },
            });
            const bg = device.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: cullUniformBuf } },
                { binding: 1, resource: { buffer: boundsBuf } },
                { binding: 2, resource: { buffer: visibleBuf } },
                { binding: 3, resource: { buffer: argsBuf } },
                { binding: 4, resource: { buffer: metaBuf } },
                { binding: 5, resource: { buffer: texBuf } },
              ],
            });
            device.queue.writeBuffer(argsBuf, 0, resetArgs);
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bg);
            pass.dispatchWorkgroups(Math.ceil(N / 256));
            pass.end();
            enc.copyBufferToBuffer(argsBuf, 0, argsReadBuf, 0, argsBytes);
            enc.copyBufferToBuffer(visibleBuf, 0, visReadBuf, 0, visBytes);
            device.queue.submit([enc.finish()]);
            await argsReadBuf.mapAsync(GPUMapMode.READ);
            await visReadBuf.mapAsync(GPUMapMode.READ);
            const argsOut = new Uint32Array(argsReadBuf.getMappedRange().slice(0));
            const visOut = new Uint32Array(visReadBuf.getMappedRange().slice(0));
            argsReadBuf.unmap();
            visReadBuf.unmap();

            const err = await device.popErrorScope();
            let mismatch = '';
            if (err) {
              mismatch = `validation:${err.message}`;
            } else {
              for (let bk = 0; bk < TOTAL_DRAW_BUCKETS; bk++) {
                const count = argsOut[bk * 5 + 1];
                const expected = expectedBuckets[bk];
                if (count !== expected.size) {
                  mismatch = `bk${bk} count=${count}!=${expected.size}`;
                  break;
                }
                const got = new Set<number>();
                for (let j = 0; j < count; j++) {
                  got.add(visOut[bk * capPerBucket + j]);
                }
                for (const id of expected) {
                  if (!got.has(id)) {
                    mismatch = `bk${bk} missing id=${id}`;
                    break;
                  }
                }
                if (mismatch) break;
              }
            }
            if (mismatch) {
              allOk = false;
              variantReports.push(`${v.label}:FAIL(${mismatch})`);
            } else {
              variantReports.push(`${v.label}:OK`);
            }
          }

          reporter.check(
            name,
            allOk,
            `subgroupMin=${adapter.info?.subgroupMinSize ?? 'n/a'} subgroupMax=${adapter.info?.subgroupMaxSize ?? 'n/a'} variants=[${variantReports.join(', ')}]`,
          );
        }
      }
    } catch (err) {
      reporter.check(name, false, `threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (device) {
        activeDevices.delete(device);
        try { device.destroy(); } catch { /* ignore */ }
      }
    }
  }

  // ── 3. Feature detection reale webgpuInWorker (no UA sniff) ──────────────
  {
    const name = 'C11: Feature detection reale webgpuInWorker (no UA sniff)';
    let headlessEngine: Hyperion | null = null;
    let tmpCanvas: HTMLCanvasElement | null = null;
    try {
      const caps = detectCapabilities();
      const expectedStatic = caps.webgpu && caps.offscreenCanvas && caps.webWorker;
      const staticOk = caps.webgpuInWorker === expectedStatic;
      const probeResult = await probeWebGpuInWorker(2000);

      tmpCanvas = (typeof document !== 'undefined' && typeof document.createElement === 'function')
        ? createHiddenCanvas(64)
        : ({
            width: 64,
            height: 64,
            clientWidth: 64,
            clientHeight: 64,
            addEventListener() {},
            removeEventListener() {},
          } as unknown as HTMLCanvasElement);
      headlessEngine = await Hyperion.create({
        canvas: tmpCanvas,
        preferredMode: 'C',
        headless: true,
      });
      const headlessOk = headlessEngine.hasRenderer === false;
      const errContractOk = new WebGpuUnavailableError('unsupported').reason === 'unsupported';

      reporter.check(
        name,
        staticOk && typeof probeResult === 'boolean' && headlessOk && errContractOk,
        `caps.webgpuInWorker=${caps.webgpuInWorker} probe=${probeResult} headless.hasRenderer=${headlessEngine.hasRenderer}`,
      );
    } catch (err) {
      reporter.check(name, false, `threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (headlessEngine) {
        try { headlessEngine.destroy(); } catch { /* ignore */ }
      }
      if (tmpCanvas && activeCanvases.has(tmpCanvas)) {
        activeCanvases.delete(tmpCanvas);
        try { tmpCanvas.remove(); } catch { /* ignore */ }
      }
    }
  }
}

export function teardownC11Checks(): void {
  for (const device of activeDevices) {
    try { device.destroy(); } catch { /* ignore */ }
  }
  activeDevices.clear();
  for (const canvas of activeCanvases) {
    try { canvas.remove(); } catch { /* ignore */ }
  }
  activeCanvases.clear();
}
