import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { githubFullName, isGithubFullName, normalizeRepoUrl, repoDirName } from "../src/shared/projects.ts"

// Repo names become URL paths (api.github.com/repos/<owner>/<repo>, the clone URL), so a name the checks accept must
// reach GitHub as itself: no segment a URL would resolve as a step (`.`, `..`), and nothing that adds a segment.
const segment = gen.oneOf(gen.constantFrom(".", "..", "...", ".git", "..git", "...git", ".github", "a.b", "-"), gen.stringOf(gen.constantFrom("a", ".", "-", "_"), { minLength: 1, maxLength: 5 }))
const name = gen.tuple(segment, segment).map(([owner, repo]) => `${owner}/${repo}`)
const input = gen
  .tuple(gen.constantFrom("", "github.com/", "https://github.com/"), name, gen.constantFrom("", ".git", "/", ".git/"))
  .map(([prefix, body, suffix]) => `${prefix}${body}${suffix}`)

const reachesGithubAsItself = (fullName: string) => {
  assert.ok(isGithubFullName(fullName), `${fullName} isn't a valid owner/repo`)
  for (const part of fullName.split("/")) assert.ok(!/^\.+$/.test(part), `${fullName} has an all-dot segment`)
  const api = new URL(`https://api.github.com/repos/${fullName}`)
  assert.equal(api.pathname, `/repos/${fullName}`, `${fullName} resolves to ${api.pathname}`)
}

propTest(
  "GitHub names: every owner/repo the checks accept reaches GitHub as itself, and clones into its own folder",
  property(gen.tuple(input, name), ([raw, bare], cx) => {
    if (isGithubFullName(bare)) reachesGithubAsItself(bare)
    const url = normalizeRepoUrl(raw)
    cx.collect(url ? "url" : "rejected")
    if (!url) return
    assert.equal(new URL(url).href, url, `${raw} normalizes to ${url}, which isn't stable`)
    const dir = repoDirName(url)
    assert.ok(!/^\.*$/.test(dir) && !dir.includes("/"), `${url} would clone into ~/work/${dir}`)
    const fullName = githubFullName(url)
    cx.collect(fullName ? "github" : "other")
    if (fullName) reachesGithubAsItself(fullName)
  })
    .example([["../x", "../x"]])
    .example([["github.com/a/...git", "a/.."]])
    .example([["https://github.com/a/..git", "./a"]])
)

propTest(
  "GitHub names: ordinary repos still parse",
  property(gen.constantFrom("octocat/dex", "github.com/octocat/dex.git", "https://github.com/octocat/dex", "https://github.com/octocat/dex.git/", "my-org/.github", "a.b/c_d"), (raw) => {
    const url = normalizeRepoUrl(raw)
    assert.ok(url, `${raw} was rejected`)
    assert.ok(githubFullName(url), `${url} has no owner/repo`)
  })
)
