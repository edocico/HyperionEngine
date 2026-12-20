import { WebGpuUnavailableError } from 'hyperion-engine';
import { startVerticalSlice } from './game';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const banner = document.getElementById('banner') as HTMLDivElement;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

startVerticalSlice(canvas).catch((err) => {
  if (err instanceof WebGpuUnavailableError) {
    showBanner(`WebGPU is required for this vertical slice (${err.reason}): ${err.message}`);
  } else {
    showBanner(`Failed to start vertical slice: ${err instanceof Error ? err.message : String(err)}`);
  }
});
