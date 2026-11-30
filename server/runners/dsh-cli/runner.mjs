import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { RUN_PORT_ENV, RUN_TOKEN_ENV } from "../../domain/run-callback.mjs"

export async function runDshCli(options, { dataDir, baseEnv, launch = spawn }) {
  const { executor, prompt, workdir, session, signal, onSession, onEvent, onPreview, contextServer } = options
  let temporary
  const args = ["--profile", "headless"]
  try {
    const patches = []
    if (executor.model) {
      const { provider, id } = executor.model
      patches.push({ id: "agent-default-model", config: { provider, model: id } })
    }
    if (contextServer) {
      patches.push({ insert: [{
        id: "mcp-dsh-task-board-run", name: "@deepseek-ai/dsh-mcp-client", config: {
          serverName: "dsh_task_board", transport: "stdio", command: contextServer.command, args: contextServer.args,
          env: { [RUN_TOKEN_ENV]: contextServer.token, [RUN_PORT_ENV]: String(contextServer.port) },
          startupTimeoutMs: 10000, failOnStartupError: true,
        },
      }] })
    }
    if (patches.length) {
      temporary = await mkdtemp(join(dataDir, "dsh-run-"))
      const patch = join(temporary, "runtime.json")
      await writeFile(patch, JSON.stringify(patches), { mode: 0o600, flag: "wx" })
      args.push("--patch", patch)
    }
    args.push("--json", "--permission-mode", "read-only", "--approval-policy", "never")
    if (session) args.push("--session-id", session)
    args.push("-")
    signal.throwIfAborted()
    return await new Promise(resolve => {
      const child = launch("dsh", args, { cwd: workdir, env: baseEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] })
      let final, launchError, killTimer
      const kill = sig => {
        if (child.pid) {
          try { process.kill(-child.pid, sig) } catch (error) {
            if (error.code !== "ESRCH") console.warn("Could not stop DSH task process group")
          }
        }
      }
      const abort = () => {
        kill("SIGTERM")
        killTimer = setTimeout(() => kill("SIGKILL"), 3000)
        killTimer.unref()
      }
      signal.addEventListener("abort", abort, { once: true })
      child.once("error", error => { launchError = error.code === "ENOENT" ? "DSH CLI 未安装。" : "DSH CLI 启动失败。" })
      child.stdin.on("error", () => {})
      child.stdin.end(prompt)
      child.stderr.resume()
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on("line", line => {
        if (signal.aborted || line.length > 1_000_000) return
        let event
        try { event = JSON.parse(line) } catch { return }
        if (event.type === "session" && typeof event.sessionId === "string") onSession(event.sessionId)
        if (event.type === "final") final = event
        if (event.type === "status" && typeof event.phase === "string") onEvent("status", "DSH · " + event.phase)
        if (event.type === "delta" && typeof event.text === "string") onPreview(event.text)
      })
      child.once("close", code => {
        lines.close()
        clearTimeout(killTimer)
        signal.removeEventListener("abort", abort)
        const output = typeof final?.text === "string" ? final.text.slice(0, 16000) : ""
        if (signal.aborted) return resolve({ status: signal.reason === "shutdown" ? "interrupted" : "stopped" })
        if (!launchError && code === 0 && final && final.reason?.kind !== "error") {
          if (output.trim()) onEvent("output", output)
          return resolve({ status: "succeeded", output })
        }
        const reason = final?.reason?.error?.code
        resolve({ status: "failed", error: launchError ?? (reason === "MISSING_CREDENTIAL"
          ? "DSH headless 未配置模型凭据。请在 DSH 模型设置里配置该 Provider。"
          : "DSH CLI 执行失败。" + (/^[A-Z0-9_]{1,50}$/.test(reason ?? "") ? " " + reason : "")) })
      })
    })
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}
