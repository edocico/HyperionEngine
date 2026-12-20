import { defineComponent, h, onBeforeUnmount, onMounted, provide, ref, shallowRef, type PropType } from 'vue';
import type { Hyperion, WebGpuUnavailableError } from 'hyperion-engine';
import { HYPERION_INJECTION_KEY, mountHyperionInVue, type HyperionCanvasConfig } from './composables';

export interface HyperionCanvasVueProps {
  config?: HyperionCanvasConfig;
  autoStart?: boolean;
}

export const HyperionCanvas = defineComponent<HyperionCanvasVueProps>({
  name: 'HyperionCanvas',
  props: {
    config: { type: Object as PropType<HyperionCanvasConfig>, required: false },
    autoStart: { type: Boolean, required: false },
  },
  emits: ['ready', 'error'],
  setup(props, { emit, slots }) {
    const containerRef = ref<HTMLDivElement | null>(null);
    const engine = shallowRef<Hyperion | null>(null);
    const status = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const error = shallowRef<WebGpuUnavailableError | Error | null>(null);
    let handle: { cancel(): void } | null = null;

    provide(HYPERION_INJECTION_KEY, { engine, status, error });

    onMounted(() => {
      const container = containerRef.value;
      if (!container) return;
      handle = mountHyperionInVue(container, props.config ?? {}, {
        autoStart: props.autoStart ?? true,
        onLoading: () => {
          status.value = 'loading';
          error.value = null;
        },
        onReady: (eng) => {
          engine.value = eng;
          status.value = 'ready';
          emit('ready', eng);
        },
        onError: (err) => {
          engine.value = null;
          status.value = 'error';
          error.value = err;
          emit('error', err);
        },
      });
    });

    onBeforeUnmount(() => {
      handle?.cancel();
      handle = null;
      engine.value = null;
      status.value = 'idle';
    });

    return () => h(
      'div',
      {
        ref: containerRef,
        style: { position: 'relative', width: '100%', height: '100%' },
        'data-hyperion-status': status.value,
      },
      [
        status.value === 'error' && error.value && slots.fallback
          ? slots.fallback({ error: error.value })
          : null,
        slots.default ? slots.default() : null,
      ],
    );
  },
});
