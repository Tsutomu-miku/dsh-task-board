import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Worker } from "node:worker_threads"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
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

test("a send waiting on the board database keeps the Loom host responsive", { skip: process.platform === "win32" }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "board-loom-lock-"))
  const routes = new Map(), actions = new Map(), notices = []
  let dispose, lock
  t.after(async () => { await lock?.terminate(); await dispose?.(); await rm(dataDir, { recursive: true, force: true }) })
  await writeFile(join(dataDir, "dsh"), [
    "#!/bin/sh", "cat >/dev/null", `printf '%s\\n' '{"type":"final","text":"fixture reply"}'`, "",
  ].join("\n"), { mode: 0o700 })
  const path = process.env.PATH
  try {
    process.env.PATH = dataDir + ":" + path
    apply({
      config: { injectMemoryContext: false }, dataDir, pluginDir: new URL("../", import.meta.url).pathname,
      onDispose(fn) { dispose = fn },
      getService(name) { if (name === "notify") return { send: notice => notices.push(notice) } },
      registerRoute(route) { routes.set(route.method + route.path, route) },
      registerAction(action) { actions.set(action.id, action) },
    })
  } finally { process.env.PATH = path }
  const request = (route, body) => routes.get(route).handler({
    query: {}, headers: body ? { "content-type": "application/json" } : {},
    signal: new AbortController().signal, body,
  })
  const { body: card } = await request("POST/action", { action: "create", title: "Fixture", prompt: "Fixture" })
  lock = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    parentPort.once("message", () => { db.exec("ROLLBACK"); db.close(); });
  `, { eval: true, execArgv: [], workerData: join(dataDir, "task-board.sqlite") })
  await new Promise((resolve, reject) => { lock.once("message", resolve); lock.once("error", reject) })
  let settled = false
  const send = request("POST/action", { action: "send", id: card.id, prompt: "Verify", executorId: "local-dsh" })
    .finally(() => { settled = true })
  try {
    await delay(60)
    assert.equal(settled, false)
    assert.match((await request("GET/styles.css")).raw.headers.get("content-type"), /text\/css/)
  } finally { lock.postMessage("release") }
  const response = await send
  assert.equal(response.status, 200)
  const runId = response.body.id
  const deadline = Date.now() + 5000
  let run
  while (Date.now() < deadline) {
    run = await actions.get("get_run").handler({ input: { cardId: card.id, runId } })
    if (run.data?.status === "succeeded" && notices.length) break
    await delay(20)
  }
  assert.equal(run.data.status, "succeeded")
  assert.equal(run.data.reply, "fixture reply")
  assert.equal(notices[0]?.dedupKey, runId)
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

test("Loom Codex and DSH runs can record an outcome with a run-scoped MCP tool", { skip: process.platform === "win32" }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "board-loom-outcome-"))
  let dispose
  t.after(async () => { await dispose?.(); await rm(dataDir, { recursive: true, force: true }) })
  const fixture = `#!${process.execPath}
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    import { Client } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"))}
    import { StdioClientTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js"))}
    const dsh = process.argv.includes("--profile")
    let config
    if (dsh) {
      const patches = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--patch") + 1], "utf8"))
      config = patches.find(patch => patch.insert)?.insert[0].config
      assert.equal(config.failOnStartupError, true)
    } else {
      assert.ok(process.argv.includes("mcp_servers.dsh_task_board.required=true"))
      const value = name => {
        const prefix = "mcp_servers.dsh_task_board." + name + "="
        return JSON.parse(process.argv.find(arg => arg.startsWith(prefix)).slice(prefix.length))
      }
      config = { command: value("command"), args: value("args"),
        env: Object.fromEntries(value("env_vars").map(name => [name, process.env[name]])) }
    }
    assert.match(readFileSync(0, "utf8"), /moves successful runs to review automatically/)
    const client = new Client({ name: "fixture-runner", version: "1.0.0" }, { capabilities: {} })
    const transport = new StdioClientTransport({ ...config, stderr: "ignore" })
    await client.connect(transport)
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["board_set_outcome"])
    const result = await client.callTool({ name: "board_set_outcome", arguments: { status: "blocked", reason: "Awaiting the fixture" } })
    assert.deepEqual(result.structuredContent, { accepted: true, outcome: { status: "blocked", reason: "Awaiting the fixture" } })
    await client.close()
    const event = dsh ? [{ type: "final", text: "Fixture result" }] : [
      { type: "item.completed", item: { type: "agent_message", text: "Fixture result" } },
      { type: "turn.completed" },
    ]
    for (const row of event) console.log(JSON.stringify(row))
  `
  await Promise.all(["codex", "dsh"].map(name => writeFile(join(dataDir, name), fixture, { mode: 0o700 })))
  const routes = new Map()
  const path = process.env.PATH
  try {
    process.env.PATH = dataDir + ":" + path
    apply({
      config: { injectMemoryContext: false }, dataDir, pluginDir: new URL("../", import.meta.url).pathname,
      onDispose(fn) { dispose = fn }, getService() {}, registerAction() {},
      registerRoute(route) { routes.set(route.method + route.path, route) },
    })
  } finally { process.env.PATH = path }
  const request = (route, body) => routes.get(route).handler({
    query: {}, headers: body ? { "content-type": "application/json" } : {},
    signal: new AbortController().signal, body,
  })
  for (const engine of ["codex", "dsh"]) {
    const card = (await request("POST/action", { action: "create", title: "Fixture " + engine, prompt: "Verify" })).body
    assert.equal((await request("POST/action", {
      action: "send", id: card.id, prompt: "Verify", executorId: "local-" + engine,
    })).status, 200)
    const deadline = Date.now() + 15000
    let result
    while (Date.now() < deadline) {
      result = (await request("GET/state")).body.cards.find(row => row.id === card.id)
      if (result.runs[0]?.finished) break
      await delay(40)
    }
    assert.equal(result.runs[0].status, "succeeded", result.runs[0].error)
    assert.equal(result.runs[0].output, "Fixture result")
    assert.equal(result.status, "blocked")
    assert.equal(result.blockedReason, "Awaiting the fixture")
  }
})

test("Loom discovers new workspace engines and bridges models, events, files and the scoped outcome tool", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "board-unified-engines-"))
  const routes = new Map(), toolCalls = []
  let dispose
  t.after(async () => { await dispose?.(); await rm(dataDir, { recursive: true, force: true }) })
  const provider = { id: "fixture-writer", name: "Fixture Writer", status: "ready",
    capabilities: { workspaceWrite: true, customMcp: true, streaming: true } }
  let list = [{ id: "chat-only", capabilities: {} }, { ...provider, id: "remote", nodeId: "edge" }]
  apply({ config: { workspace: dataDir }, dataDir, pluginDir: new URL("../", import.meta.url).pathname,
    onDispose(fn) { dispose = fn }, getService() {}, registerAction() {},
    registerRoute(route) { routes.set(route.method + route.path, route) },
    engines: {
      list: () => list,
      async listModels(id) { assert.equal(id, provider.id); return [{ id: "writer-model", name: "Writer Model", isDefault: true }] },
      async run(id, request) {
        assert.equal(id, provider.id)
        assert.equal(request.sandbox, "workspace-write")
        assert.equal(request.model, "writer-model")
        assert.equal(request.workdir, dataDir)
        assert.equal(request.attachments[0].name, "fixture.txt")
        assert.equal(await readFile(request.attachments[0].path, "utf8"), "test file")
        const mcp = request.mcpServers.dsh_task_board
        assert.deepEqual(mcp.approveTools, ["board_set_outcome"])
        const client = new Client({ name: "fixture-runner", version: "1.0.0" }, { capabilities: {} })
        const transport = new StdioClientTransport({ ...mcp, stderr: "ignore" })
        try {
          await client.connect(transport)
          toolCalls.push((await client.listTools()).tools.map(tool => tool.name))
          const response = await client.callTool({ name: "board_set_outcome", arguments: { status: "blocked", reason: "Synthetic blocker" } })
          assert.equal(response.structuredContent.accepted, true)
        } finally { await client.close() }
        request.onSession("fixture-session")
        request.onPreview("preview")
        request.onUsage(13, "run")
        request.onEvent("output", "Fixture output")
        return { ok: true, text: "Fixture output", nativeSessionId: "fixture-session" }
      },
    },
  })
  const request = (route, body) => routes.get(route).handler({
    query: {}, headers: body ? { "content-type": "application/json" } : {},
    signal: new AbortController().signal, body,
  })
  assert.deepEqual((await request("GET/state")).body.executors, [])
  list = [...list, provider]
  const environment = (await request("GET/environment")).body
  assert.deepEqual(environment.engines.map(item => item.id), [provider.id])
  assert.equal(environment.models[provider.id][0].id, "writer-model")
  const executor = "local-" + provider.id
  assert.equal((await request("POST/action", { action: "save-executor", id: executor,
    name: "Fixture", engine: provider.id, sandbox: "workspace-write", model: { id: "writer-model" } })).status, 200)
  const card = (await request("POST/action", { action: "create", title: "Fixture", prompt: "Verify", executorId: executor })).body
  assert.equal((await request("POST/action", { action: "send", id: card.id, prompt: "Verify",
    attachments: [{ name: "fixture.txt", data: Buffer.from("test file").toString("base64") }] })).status, 200)
  let inspected
  for (let attempt = 0; attempt < 120; attempt++) {
    inspected = (await request("GET/state")).body.cards[0]
    if (inspected.runs[0]?.finished) break
    await delay(25)
  }
  assert.equal(inspected.status, "blocked", inspected.runs[0]?.error)
  assert.equal(inspected.blockedReason, "Synthetic blocker")
  assert.equal(inspected.runs[0].session, "fixture-session")
  assert.equal(inspected.runs[0].usage.tokenCount, 13)
  assert.equal(inspected.runs[0].output, "Fixture output")
  assert.deepEqual(toolCalls, [["board_set_outcome"]])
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
