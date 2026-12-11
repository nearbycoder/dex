import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import { test } from "node:test"
import { provisionVm } from "../src/agent/provision.ts"
import type { VmSetupContext } from "../src/agent/vm.ts"
import type { ProjectProfile } from "../src/shared/projects.ts"

const project: ProjectProfile = {
  id: "p1",
  name: "Site",
  description: "",
  icon: "briefcase",
  color: "sky",
  repos: [],
  setupScript: "npm ci",
  instructions: "",
  starter: "",
  vmSize: null,
  image: null,
  createdAt: 0,
  updatedAt: 0
} as unknown as ProjectProfile

// A VM whose setup script finishes after `polls` checks.
function vm(polls: number, signal: AbortSignal) {
  let checks = 0
  const lines: string[] = []
  const setup: VmSetupContext = {
    signal,
    step: () => {},
    run: async () => ({ exitCode: 0, output: "" }),
    quiet: async (command) => {
      if (!command.includes("setup.exit")) return { exitCode: 0, stdout: "", stderr: "" } as never
      checks++
      return { exitCode: 0, stdout: checks >= polls ? "6 0\nready\n" : "0 \n", stderr: "" } as never
    },
    writeFile: async () => {},
    spawn: async () => {},
    begin: () => ({ append: (text) => void lines.push(text), finish: () => {} })
  }
  return { setup, lines, checks: () => checks }
}

test("provision: polling a long setup script leaves no abort listeners behind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const controller = new AbortController()
  const fake = vm(40, controller.signal)
  const done = provisionVm(fake.setup, { github: null, project, env: null })
  while (fake.checks() < 40) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(3_000)
  }
  await done
  assert.deepEqual(fake.lines, ["ready\n"])
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
})

test("provision: stopping setup ends the wait at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const controller = new AbortController()
  const fake = vm(Infinity, controller.signal)
  const done = provisionVm(fake.setup, { github: null, project, env: null })
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(3_000)
  }
  controller.abort(new Error("stopped"))
  await assert.rejects(done, /stopped/)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
})
