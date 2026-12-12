import { cloudflare } from "@cloudflare/vite-plugin"
import tailwindcss from "@tailwindcss/vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import agents from "agents/vite"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

/**
 * Stamped into every build, so the running agent can report which code it is (see DexState.build) and an open app
 * can tell a deploy has landed (client/lib/updates.tsx). Vite loads this config once per environment (client,
 * Worker), so keep the first value for the whole process: the two bundles must agree.
 */
const BUILD_ID = (process.env.DEX_BUILD_ID ??= new Date().toISOString())

export default defineConfig({
  define: { __DEX_BUILD__: JSON.stringify(BUILD_ID) },
  server: { port: 5173 },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                // Coalesce statically shared Lucide icons into one chunk while keeping OpenUI's dynamic-only icons lazy.
                {
                  name: "lucide-icons",
                  test: /node_modules\/lucide-react\//,
                  minShareCount: 2,
                  priority: 20
                }
              ]
            }
          }
        }
      }
    }
  },
  resolve: {
    tsconfigPaths: true,
    alias: [
      // OpenUI's code blocks import the full highlighter (every Prism language, ~750 KB) and every theme; use light builds.
      { find: /^react-syntax-highlighter$/, replacement: fileURLToPath(new URL("./src/client/openui/shims/syntax-highlighter.ts", import.meta.url)) },
      {
        find: /^react-syntax-highlighter\/dist\/cjs\/styles\/prism(\/index\.js)?$/,
        replacement: fileURLToPath(new URL("./src/client/openui/shims/syntax-styles.ts", import.meta.url))
      },
      // react-day-picker only reads `enUS` from the barrel; aliasing avoids pulling all ~90 date-fns locales.
      { find: /^date-fns\/locale$/, replacement: "date-fns/locale/en-US" },
      // @huggingface/transformers imports `onnxruntime-web/webgpu`, whose default bundle statically references
      // the 25.6 MiB asyncify WASM (over Cloudflare Workers' 25 MiB asset cap). Point it at the extern-wasm build
      // so whisper.worker.ts serves the 14 MiB standard SIMD WASM instead.
      {
        find: /^onnxruntime-web\/webgpu$/,
        replacement: fileURLToPath(new URL("../../node_modules/onnxruntime-web/dist/ort.wasm.min.mjs", import.meta.url))
      }
    ]
  },
  plugins: [
    // Transforms @callable() decorators and keeps just-bash Worker-safe.
    agents(),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    tanstackStart(),
    viteReact()
  ]
})
