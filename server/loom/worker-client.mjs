import { Worker } from "node:worker_threads"
import { BoardError } from "../errors.mjs"

export function openBoardWorker({ options, dshModels, dataDir, cliEnv, engines, injectMemory, rolePrompt, onRunFinished }) {
  const pending = new Map()
  let worker, nextId = 0, closing
  const unavailable = () => new BoardError(503, "任务看板暂时不可用，请稍后重试。")

  function start() {
    const engineRequests = new Map()
    const current = new Worker(new URL("./worker.mjs", import.meta.url), {
      workerData: { options, dshModels, dataDir, injectMemory, useEngines: !!engines }, env: cliEnv, execArgv: [],
    })
    current.on("message", message => {
      if (message.type === "engine-abort") {
        engineRequests.get(message.id)?.abort(message.reason)
        return
      }
      if (message.type === "engine-request" && engines) {
        const { id, operation, engine, refresh, request } = message
        const controller = new AbortController()
        engineRequests.set(id, controller)
        const report = name => (...args) => {
          if (worker === current && !controller.signal.aborted)
            current.postMessage({ type: "engine-event", id, name, args })
        }
        void Promise.resolve().then(() => {
          if (operation === "list") return engines.list()
          if (operation === "models") return engines.listModels(engine, { refresh, signal: controller.signal })
          if (operation === "run") return engines.run(engine, {
            ...request, signal: controller.signal, onSession: report("onSession"), onPreview: report("onPreview"),
            onUsage: report("onUsage"), onEvent: report("onEvent"),
          })
          throw new Error("Unsupported engine operation")
        }).then(value => {
          if (worker === current) current.postMessage({ type: "engine-result", id, value })
        }, () => {
          if (worker === current) current.postMessage({ type: "engine-result", id, error: "引擎请求失败。" })
        }).finally(() => engineRequests.delete(id))
        return
      }
      if (message.type === "memory") {
        void rolePrompt(message.rolePrompt).catch(() => message.rolePrompt).then(value => {
          if (worker === current) current.postMessage({ type: "memory-result", id: message.id, value })
        })
        return
      }
      if (message.type === "finished") {
        void Promise.resolve().then(() => onRunFinished(message.result))
          .catch(() => console.warn("dsh-task-board: run notification failed"))
        return
      }
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      if (message.error) {
        const { status, text } = message.error
        request.reject(status ? new BoardError(status, text) : new Error(text))
      } else request.resolve(message.value)
    })
    function disconnect() {
      if (worker !== current) return
      worker = undefined
      for (const controller of engineRequests.values()) controller.abort("shutdown")
      engineRequests.clear()
      for (const { reject } of pending.values()) reject(unavailable())
      pending.clear()
    }
    current.on("error", disconnect)
    current.on("exit", disconnect)
    worker = current
  }

  function request(method, args) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      try {
        worker.postMessage({ type: "request", id, method, args })
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
    })
  }

  return {
    async call(method, ...args) {
      if (closing || pending.size >= 32) throw unavailable()
      if (!worker) start()
      return request(method, args)
    },
    close() {
      if (closing) return closing
      const current = worker
      closing = current ? request("close", []).finally(() => current.terminate()) : Promise.resolve()
      return closing
    },
  }
}
