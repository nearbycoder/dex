// Lets `node --test` load app modules the way Vite does. "~/x" means src/x, a relative
// import may leave out its .ts/.tsx extension or name a folder's index, and app
// TypeScript is compiled with esbuild, so constructor parameter properties and TSX work
// too (Node itself only strips types). Loaded with `node --import ./tests/support/resolve.ts`.
// tear model tests run under Bun, which does all of this itself.
import { transformSync } from "esbuild"
import { readFileSync, statSync } from "node:fs"
import { registerHooks } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const APP = fileURLToPath(new URL("../../", import.meta.url))
const SRC = `${APP}src/`
const CANDIDATES = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.tsx"]

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false

function locate(path: string): string | undefined {
  for (const suffix of CANDIDATES) if (isFile(path + suffix)) return path + suffix
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let path: string | undefined
    if (specifier.startsWith("~/")) path = SRC + specifier.slice(2)
    else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      path = fileURLToPath(new URL(specifier, context.parentURL))
    }
    const found = path === undefined ? undefined : locate(path)
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const match = /\.(tsx?)$/.exec(url)
    if (!match || !url.startsWith("file:")) return nextLoad(url, context)
    const path = fileURLToPath(url)
    if (!path.startsWith(APP) || path.includes("/node_modules/")) return nextLoad(url, context)
    const { code } = transformSync(readFileSync(path, "utf8"), {
      loader: match[1] as "ts" | "tsx",
      format: "esm",
      target: "es2023",
      jsx: "automatic",
      sourcefile: path,
      sourcemap: "inline",
    })
    return { format: "module", source: code, shortCircuit: true }
  },
})
