import assert from "node:assert/strict"
import test from "node:test"
import { serveTour } from "../src/server/tour.ts"

for (const [query, file] of [
  ["?v=launch", "dex-tour.mp4"],
  ["?cut=preview", "dex-preview.mp4"],
  ["?cut=other", "dex-tour.mp4"]
]) {
  test(`the landing player serves byte ranges from ${file} for ${query}`, async () => {
    const env = {
      ASSETS: {
        async fetch(url: URL) {
          assert.equal(url.pathname, `/landing/${file}`)
          return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-length": "4" } })
        }
      }
    } as unknown as Env
    for (const method of ["HEAD", "GET"]) {
      const request = new Request(`https://dex.example/tour.mp4${query}`, { method, headers: { range: "bytes=1-2" } })
      const response = await serveTour(request, env)
      assert.equal(response.status, 206)
      assert.equal(response.headers.get("content-type"), "video/mp4")
      assert.equal(response.headers.get("content-range"), "bytes 1-2/4")
      assert.equal(response.headers.get("content-length"), "2")
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], method === "HEAD" ? [] : [2, 3])
    }
  })
}
