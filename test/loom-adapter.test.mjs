import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { apply, withSharedMemory } from "../hub-host.mjs"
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
    registerAction() {},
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

test("Loom Actions create, list, dispatch and read the existing board", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "board-actions-"))
  const { openBoard } = await import("../server/domain/board-service.mjs")
  const { registerBoardActions } = await import("../server/domain/loom-actions.mjs")
  const actions = new Map()
  const board = openBoard({
    database: join(dataDir, "board.sqlite"), workdir: dataDir,
    run: async task => {
      task.onEvent("output", "fixture reply")
      return { status: "succeeded", output: "fixture reply" }
    },
  })
  t.after(async () => { await board.close(); await rm(dataDir, { recursive: true, force: true }) })
  registerBoardActions({ registerAction: action => actions.set(action.id, action) }, () => board, dataDir)
  assert.deepEqual([...actions.keys()], ["list_cards", "get_card", "create_card", "run_card", "get_run"])
  const call = (name, input) => actions.get(name).handler({ input, actor: "agent:plugin:loom-bot" })
  assert.equal((await call("create_card", { title: "Outside", workdir: "/" })).ok, false)
  const created = await call("create_card", { title: "Read the summary", prompt: "QA", executor: "codex" })
  assert.equal(created.ok, true)
  const cardId = created.data.cardId
  assert.equal((await call("list_cards", { query: "summary" })).data.cards[0].id, cardId)
  assert.equal((await call("get_card", { cardId })).data.card.id, cardId)
  const dispatched = await call("run_card", { cardId, message: "Safe test" })
  assert.equal(dispatched.ok, true)
  const runId = dispatched.data.runId
  let completed
  for (let i = 0; i < 30; i++) {
    completed = await call("get_run", { cardId, runId })
    if (completed.data.status === "succeeded") break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(completed.data.status, "succeeded")
  assert.equal(completed.data.output, "fixture reply")
})

test("the optional memory context is bounded and only added to a new runner session", async () => {
  const context = { config: {}, getService: () => ({
    readCore: async () => ({ user: "# USER\n", memory: "<!-- loom-memory fixture -->\n请保留原部署。" + "x".repeat(3000) + "共享约定" }),
  }) }
  const task = { rolePrompt: "Existing role", prompt: "Do the assigned work" }
  const updated = await withSharedMemory(task, context)
  assert.match(updated.rolePrompt, /Existing role[\s\S]*<loom-shared-memory>[\s\S]*共享约定/)
  assert.doesNotMatch(updated.rolePrompt, /loom-memory fixture/)
  assert.ok(updated.rolePrompt.match(/<loom-shared-memory>\n([\s\S]+)\n<\/loom-shared-memory>/)[1].length <= 2000)
  assert.equal(updated.prompt, task.prompt)
  const resumed = { ...task, session: "native" }
  assert.equal(await withSharedMemory(resumed, context), resumed)
  assert.equal(await withSharedMemory(task, { ...context, config: { injectMemoryContext: false } }), task)
  assert.equal(await withSharedMemory(task, { config: {}, getService: () => undefined }), task)
})
