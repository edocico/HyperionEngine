import { defineConfig, type Plugin } from "vite";

function basisTranscoderEsmPlugin(): Plugin {
  return {
    name: "hyperion-basis-transcoder-esm",
    transform(code, id) {
      if (id.split("?")[0].endsWith("/vendor/basis_transcoder.js")) {
        return {
          code: `const exports = {}; const module = { exports };\n${code}\nexport default module.exports.default ?? module.exports;\n`,
          map: null,
        };
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [basisTranscoderEsmPlugin()],
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  define: {
    __DEV__: JSON.stringify(process.env.NODE_ENV !== "production"),
  },
  worker: {
    format: "es",
    plugins: () => [basisTranscoderEsmPlugin()],
  },
  build: {
    target: "esnext",
  },
});
