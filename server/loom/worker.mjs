import { join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { resolveWorkspace } from "../config.mjs"
import { BoardError } from "../errors.mjs"
import { openBoard } from "../domain/board-service.mjs"
import { registerBoardActions } from "../domain/loom-actions.mjs"
import { createEnvironment } from "../runners/environment.mjs"
import { createRunnerDispatcher } from "../runners/index.mjs"
import { runDshCli } from "../runners/dsh-cli/runner.mjs"
import { boardModels, runBoardEngine } from "./engine-adapter.mjs"

const { options, dshModels, dataDir, injectMemory, useEngines } = workerData
const cliEnv = { ...process.env }
const catalog = {
  agentPresets: { list: async () => [] },
  sessionController: {
    modelCatalog: async () => ({
      groups: [...new Set(dshModels.map(model => model.provider))].map(id => ({
        id, name: id, models: dshModels.filter(model => model.provider === id),
      })),
    }),
  },
}
const localEnvironment = useEngines ? undefined : createEnvironment(catalog, cliEnv)
const dispatch = useEngines ? undefined : createRunnerDispatcher(catalog, {
  environment: localEnvironment, codexTempDir: join(dataDir, "codex-tmp"), outcomeOnly: true,
  baseEnv: cliEnv,
  dshRunner: task => runDshCli(task, { baseEnv: cliEnv, dataDir }),
})
const engineRequests = new Map()
let engines = [], nextEngineId = 0, engineLoad
function engineCall(operation, parameters = {}, signal, callbacks) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const id = ++nextEngineId
    const abort = () => parentPort.postMessage({ type: "engine-abort", id, reason: signal.reason })
    const cleanup = () => signal?.removeEventListener("abort", abort)
    engineRequests.set(id, { resolve, reject, callbacks, cleanup })
    signal?.addEventListener("abort", abort, { once: true })
    parentPort.postMessage({ type: "engine-request", id, operation, ...parameters })
  })
}
async function loadEngines() {
  engineLoad ??= engineCall("list").then(value => { engines = value }).finally(() => { engineLoad = undefined })
  return engineLoad
}
const environment = localEnvironment ?? {
  async models(engine, _workdir, refresh) {
    if (!engines.some(item => item.id === engine)) return []
    return boardModels(await engineCall("models", { engine, refresh }), engine)
  },
  async read(workdir, refresh) {
    const models = await Promise.all(engines.map(async ({ id }) => [id, await this.models(id, workdir, refresh).catch(() => [])]))
    return { engines, unifiedEngines: true, presets: [], models: Object.fromEntries(models),
      dshModel: engines.find(item => item.id === "dsh")?.defaultModel ?? null, codexVersion: null }
  },
}
const memory = new Map()
let nextMemoryId = 0
async function run(task) {
  if (injectMemory && !task.session) {
    task.signal.throwIfAborted()
    const rolePrompt = await new Promise(resolve => {
      const id = ++nextMemoryId
      function finish(value) {
        memory.delete(id)
        task.signal.removeEventListener("abort", abort)
        resolve(value)
      }
      function abort() { finish(task.rolePrompt) }
      task.signal.addEventListener("abort", abort, { once: true })
      memory.set(id, finish)
      parentPort.postMessage({ type: "memory", id, rolePrompt: task.rolePrompt })
    })
    task = { ...task, rolePrompt }
  }
  if (useEngines) {
    await loadEngines()
    return runBoardEngine(task, engines.find(engine => engine.id === task.engine), engineCall, dataDir)
  }
  return dispatch(task)
}

let board
const getBoard = () => board ??= openBoard({
  ...options, database: join(dataDir, "task-board.sqlite"), models: environment.models, run, outcomeOnly: true,
  ...(useEngines && { engineCatalog: () => engines }),
  onRunFinished: result => parentPort.postMessage({ type: "finished", result }),
})
const actions = new Map()
registerBoardActions({ registerAction: action => actions.set(action.id, action) }, getBoard, options.workdir)
const boardMethods = new Set(["read", "delivery", "worktrees", "file", "conversation", "events", "activity", "act"])

async function handle(method, args) {
  if (method === "close") return board?.close()
  if (useEngines) {
    await loadEngines()
    board?.refreshExecutors()
  }
  if (method === "action") {
    const [id, input, actor] = args
    return actions.get(id).handler({ input, actor })
  }
  if (method === "environment") {
    const [dir, refresh] = args
    return environment.read(dir ? resolveWorkspace(dir) : options.workdir, refresh)
  }
  if (boardMethods.has(method)) return getBoard()[method](...args)
  throw new BoardError(400, "无效的看板操作。")
}

parentPort.on("message", async message => {
  const { type, id, method, args } = message
  if (type === "engine-result" || type === "engine-event") {
    const pending = engineRequests.get(id)
    if (!pending) return
    if (type === "engine-event") {
      try { pending.callbacks?.[message.name]?.(...message.args) }
      catch { parentPort.postMessage({ type: "engine-abort", id, reason: "persistence" }) }
      return
    }
    engineRequests.delete(id)
    pending.cleanup()
    if (message.error) pending.reject(new Error(message.error))
    else pending.resolve(message.value)
    return
  }
  if (type === "memory-result") {
    memory.get(id)?.(message.value)
    return
  }
  try {
    parentPort.postMessage({ id, value: await handle(method, args) })
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof BoardError
      ? { status: error.status, text: error.message }
      : { text: "看板操作失败。" } })
  }
})
