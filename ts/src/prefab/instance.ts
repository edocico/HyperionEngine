import type { EntityHandle } from '../entity-handle';
import type { JointHandle } from '../physics-api';

/**
 * A live instance of a spawned prefab.
 *
 * Holds the root `EntityHandle`, a map of all descendant handles (direct names
 * and dot-separated paths such as `'turret.muzzle'`), any spawned joints, and
 * nested `PrefabInstance` sub-hierarchies.
 *
 * Implements `Disposable` for use with `using` declarations.
 */
export class PrefabInstance implements Disposable {
  readonly name: string;
  readonly root: EntityHandle;
  readonly joints: readonly JointHandle[];
  private readonly children: Map<string, EntityHandle>;
  private readonly subInstances: Map<string, PrefabInstance>;
  private readonly rootZ: number;

  constructor(
    name: string,
    root: EntityHandle,
    children: Map<string, EntityHandle>,
    rootZ: number = 0,
    joints: readonly JointHandle[] = [],
    subInstances: Map<string, PrefabInstance> = new Map(),
  ) {
    this.name = name;
    this.root = root;
    this.children = children;
    this.rootZ = rootZ;
    this.joints = joints;
    this.subInstances = subInstances;
  }

  /** Look up a descendant handle by direct name or dot-path (e.g. `'turret.muzzle'`). */
  child(key: string): EntityHandle | undefined {
    return this.children.get(key);
  }

  /** Look up a nested `PrefabInstance` spawned inside this prefab by dot-path. */
  subInstance(path: string): PrefabInstance | undefined {
    return this.subInstances.get(path);
  }

  /** List all descendant keys/paths in insertion order. */
  get childNames(): string[] {
    return [...this.children.keys()];
  }

  /** Return all entities belonging to this instance (root first, followed by all descendants). */
  get allEntities(): EntityHandle[] {
    return [this.root, ...this.children.values()];
  }

  /**
   * Move the entire prefab by setting the root position.
   * Children follow automatically via the scene graph.
   * Z is preserved from the template's root position (or spawn override) at spawn time.
   */
  moveTo(x: number, y: number): void {
    this.root.position(x, y, this.rootZ);
  }

  /** Propagate visibility to root and all live descendants. */
  setVisible(visible: boolean): void {
    if (this.root.alive) this.root.visible(visible);
    for (const child of this.children.values()) {
      if (child.alive) child.visible(visible);
    }
  }

  /** Propagate active simulation flag to root and all live descendants. */
  setActive(active: boolean): void {
    if (this.root.alive) this.root.active(active);
    for (const child of this.children.values()) {
      if (child.alive) child.active(active);
    }
  }

  /**
   * Destroy all entities in this prefab instance in bottom-up order
   * (deepest descendants first, root last) to maintain scene graph integrity.
   */
  destroyAll(): void {
    const childList = [...this.children.values()];
    for (let i = childList.length - 1; i >= 0; i--) {
      if (childList[i].alive) childList[i].destroy();
    }
    if (this.root.alive) this.root.destroy();
  }

  /** Disposable protocol — delegates to `destroyAll()`. */
  [Symbol.dispose](): void {
    this.destroyAll();
  }
}
