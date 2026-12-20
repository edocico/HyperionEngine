export type CanvasNodeKind =
  | 'roundedRect'
  | 'rect'
  | 'circle'
  | 'ellipse'
  | 'line'
  | 'polyline'
  | 'polygon'
  | 'path'
  | 'gradient'
  | 'boxShadow'
  | 'text'
  | 'group';

export type RgbaColor = readonly [number, number, number, number];

export interface CanvasGradientSpec {
  readonly type: 'linear' | 'radial';
  readonly angle?: number;
  readonly stops: readonly { readonly pos: number; readonly color: RgbaColor }[];
}

export interface CanvasShadowSpec {
  readonly blur: number;
  readonly color: RgbaColor;
  readonly offsetX?: number;
  readonly offsetY?: number;
}

export interface CanvasNode {
  readonly id: string;
  readonly kind: CanvasNodeKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly depth: number;
  readonly opacity: number;
  readonly fill?: RgbaColor;
  readonly stroke?: RgbaColor;
  readonly strokeWidth?: number;
  readonly radius?: number;
  readonly text?: string;
  readonly fontSize?: number;
  readonly fontFamily?: string;
  readonly gradient?: CanvasGradientSpec;
  readonly shadow?: CanvasShadowSpec;
  readonly points?: readonly (readonly [number, number])[];
  readonly svgPath?: string;
  readonly parentId?: string;
  readonly meta?: Record<string, unknown>;
}

export interface CanvasDocumentSnapshot {
  readonly version: 1;
  readonly nodes: CanvasNode[];
}

export interface PeerPresence {
  readonly clientId: string;
  readonly name: string;
  readonly color: RgbaColor;
  readonly cursor?: readonly [number, number];
  readonly selectedNodeIds: readonly string[];
  readonly outlineStyleIndex: number;
}

export class CanvasDocument {
  private readonly nodes = new Map<string, CanvasNode>();

  constructor(initial: readonly CanvasNode[] = []) {
    for (const node of initial) this.nodes.set(node.id, structuredCloneNode(node));
  }

  get size(): number {
    return this.nodes.size;
  }

  get(id: string): CanvasNode | null {
    const n = this.nodes.get(id);
    return n ? structuredCloneNode(n) : null;
  }

  list(): CanvasNode[] {
    return Array.from(this.nodes.values(), structuredCloneNode);
  }

  upsert(node: CanvasNode): void {
    this.nodes.set(node.id, structuredCloneNode(node));
  }

  delete(id: string): boolean {
    return this.nodes.delete(id);
  }

  clear(): void {
    this.nodes.clear();
  }

  toSnapshot(): CanvasDocumentSnapshot {
    return { version: 1, nodes: this.list() };
  }

  static fromSnapshot(snapshot: CanvasDocumentSnapshot): CanvasDocument {
    return new CanvasDocument(snapshot.nodes);
  }
}

export function structuredCloneNode(node: CanvasNode): CanvasNode {
  return {
    ...node,
    ...(node.fill ? { fill: [...node.fill] as RgbaColor } : {}),
    ...(node.stroke ? { stroke: [...node.stroke] as RgbaColor } : {}),
    ...(node.gradient ? {
      gradient: {
        ...node.gradient,
        stops: node.gradient.stops.map((s) => ({ pos: s.pos, color: [...s.color] as RgbaColor })),
      },
    } : {}),
    ...(node.shadow ? { shadow: { ...node.shadow, color: [...node.shadow.color] as RgbaColor } } : {}),
    ...(node.points ? { points: node.points.map((p) => [p[0], p[1]] as const) } : {}),
    ...(node.meta ? { meta: { ...node.meta } } : {}),
  };
}
