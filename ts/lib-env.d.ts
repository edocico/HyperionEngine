// Minimal internal ambient declarations for building `dist-lib` without `vite/client`.
// Note: `.d.ts` input files are not emitted into `dist-lib/types/`, so published
// consumer declarations depend only on `@webgpu/types`.

declare const __DEV__: boolean;

declare module "*.wgsl?raw" {
  const content: string;
  export default content;
}

declare module "*/vendor/basis_transcoder.js" {
  const createModule: (moduleArg?: {
    locateFile?: (path: string, scriptDirectory: string) => string;
  }) => Promise<unknown>;
  export default createModule;
}

interface ImportMeta {
  readonly hot?: {
    accept(dep: string, cb: (mod: { default: string } | undefined) => void): void;
  };
}
