import { createElement, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Hyperion, WebGpuUnavailableError } from 'hyperion-engine';
import { HyperionContext, type HyperionStatus } from './context';
import { mountHyperionStrictSafe, type HyperionCanvasConfig } from './use-hyperion';

export interface HyperionCanvasProps {
  readonly config?: HyperionCanvasConfig;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly autoStart?: boolean;
  readonly onReady?: (engine: Hyperion) => void;
  readonly onError?: (err: WebGpuUnavailableError | Error) => void;
  readonly fallback?: ReactNode | ((error: WebGpuUnavailableError | Error) => ReactNode);
  readonly children?: ReactNode;
}

/**
 * `StrictMode`-safe React 18/19 component that renders a container `<div>`,
 * creates a brand-new `<canvas>` per effect lifecycle (preventing double
 * `transferControlToOffscreen()` errors under `<StrictMode>`), and provides
 * `HyperionContext` to child components.
 */
export function HyperionCanvas(props: HyperionCanvasProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [engine, setEngine] = useState<Hyperion | null>(null);
  const [status, setStatus] = useState<HyperionStatus>('idle');
  const [error, setError] = useState<WebGpuUnavailableError | Error | null>(null);

  const propsRef = useRef(props);
  propsRef.current = props;

  const cfgKey = JSON.stringify({
    headless: Boolean(props.config?.headless),
    preferredMode: props.config?.preferredMode ?? 'auto',
    physics: props.config?.physics ?? false,
    renderMode: props.config?.renderMode ?? 'continuous',
    maxEntities: props.config?.maxEntities,
    msaa: props.config?.msaa,
    alphaMode: props.config?.alphaMode,
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const latest = propsRef.current;
    const handle = mountHyperionStrictSafe(container, latest.config ?? {}, {
      autoStart: latest.autoStart,
      onLoading: () => {
        setStatus('loading');
        setError(null);
      },
      onReady: (eng) => {
        setEngine(eng);
        setStatus('ready');
        latest.onReady?.(eng);
      },
      onError: (err) => {
        setEngine(null);
        setStatus('error');
        setError(err);
        latest.onError?.(err);
      },
    });
    return () => {
      handle.cancel();
      setEngine(null);
      setStatus('idle');
    };
  }, [cfgKey]);

  const ctxValue = useMemo(() => ({ engine, status, error }), [engine, status, error]);

  const fallbackNode = status === 'error' && error && props.fallback
    ? (typeof props.fallback === 'function' ? props.fallback(error) : props.fallback)
    : null;

  return createElement(
    HyperionContext.Provider,
    { value: ctxValue },
    createElement(
      'div',
      {
        ref: containerRef,
        className: props.className,
        style: { position: 'relative', width: '100%', height: '100%', ...props.style },
        'data-hyperion-status': status,
      },
      fallbackNode,
      props.children,
    ),
  );
}
