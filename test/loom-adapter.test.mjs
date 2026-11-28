import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { apply } from "../hub-host.mjs"
import { runDshCli } from "../server/runners/dsh-cli/runner.mjs"

test("the Loom host opens its own board, reuses the route handlers and serves CSS", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "board-loom-"))
  const routes = new Map()
  let dispose
  t.after(async () => { await dispose?.(); await rm(dataDir, { recursive: true, force: true }) })
  const options = {
    config: {}, dataDir, pluginDir: new URL("../", import.meta.url).pathname,
    onDispose(fn) { dispose = fn }, getService() {},
    registerRoute(route) { routes.set(route.method + route.path, route) },
  }
  apply(options)
  const request = { query: {}, headers: {}, signal: new AbortController().signal }
  const state = await routes.get("GET/state").handler(request)
  assert.equal(state.status, 200)
  assert.deepEqual(state.body.cards, [])
  assert.deepEqual(state.body.executors.map(item => item.id).sort(), ["local-codex", "local-dsh"])
  const css = await routes.get("GET/styles.css").handler(request)
  assert.match(css.raw.headers.get("content-type"), /text\/css/)
  assert.ok((await css.raw.text()).includes(".dsh-task-board"))
  assert.ok(routes.get("POST/action").maxBodyBytes > 10 * 1024 * 1024)
  const original = dispose
  const card = await routes.get("POST/action").handler({
    ...request, headers: { "content-type": "application/json" },
    body: { action: "create", title: "Persisted", prompt: "Run after reload" },
  })
  assert.equal(card.status, 200)
  apply(options)
  await original()
  const reloaded = await routes.get("GET/state").handler(request)
  assert.equal(reloaded.body.cards[0].title, "Persisted")
})

test("DSH CLI uses stdin, emits progress, and stores the final assistant reply", async () => {
  const events = []
  const result = await runDshCli({
    executor: {}, prompt: "verify", workdir: process.cwd(), signal: new AbortController().signal,
    onEvent: (...args) => events.push(args), onSession: id => events.push(["session", id]), onPreview() {},
  }, {
    launch(binary, args, options) {
      assert.equal(binary, "dsh")
      assert.deepEqual(args, ["--profile", "headless", "--json", "--permission-mode", "read-only", "--approval-policy", "never", "-"])
      return spawn(process.execPath, ["-e", `
        const data = require("node:fs").readFileSync(0, "utf8")
        console.log(JSON.stringify({type: "session", sessionId: "test-session"}))
        console.log(JSON.stringify({type: "status", phase: "step_start"}))
        console.log(JSON.stringify({type: "final", text: data}))
      `], options)
    },
  })
  assert.deepEqual(result, { status: "succeeded", output: "verify" })
  assert.deepEqual(events, [["session", "test-session"], ["status", "DSH · step_start"], ["output", "verify"]])
})
