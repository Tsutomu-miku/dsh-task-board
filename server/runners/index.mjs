import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { validateModel } from "../domain/models.mjs"
import { runCodex } from "./codex/runner.mjs"
import { runDsh } from "./dsh/runner.mjs"

export function createRunnerDispatcher(ctx, { environment, codexTempDir, dshRunner = options => runDsh(ctx, options), outcomeOnly = false, baseEnv }) {
  async function contextServer(access) {
    const port = await access?.port
    if ((outcomeOnly || access?.token) && !port) throw new Error("无法启动本机看板回调。")
    const args = outcomeOnly
      ? [fileURLToPath(new URL("../../dist/board-run-mcp.cjs", import.meta.url))]
      : [fileURLToPath(new URL("../mcp/main.mjs", import.meta.url)), "--profile-dir", ctx.profileContext.dir]
    if (!outcomeOnly && access?.token) args.push("--run-access")
    if (!outcomeOnly && access?.canDelegate) args.push("--allow-delegate")
    return { command: process.execPath, args, token: access?.token, port,
      canDelegate: !outcomeOnly && access?.canDelegate, required: outcomeOnly }
  }

  return async function dispatchRun(options) {
    const { executor, signal, boardAccess } = options
    const modelDir = options.sourceWorkdir ?? options.workdir
    if (executor.model) validateModel(executor.model, await environment.models(options.engine, modelDir))
    signal.throwIfAborted()
    const prompt = [options.rolePrompt, options.prompt].filter(Boolean).join("\n\n")
    if (options.engine === "dsh") {
      return dshRunner({ ...options, prompt, ...(outcomeOnly && { contextServer: await contextServer(boardAccess) }) })
    }
    let attachmentDir
    try {
      const attachments = []
      if (options.attachments?.length) {
        await mkdir(codexTempDir, { recursive: true, mode: 0o700 })
        attachmentDir = await mkdtemp(join(codexTempDir, "attachments-"))
        for (const file of options.attachments) {
          const suffix = extname(file.name)
          const extension = file.inline ? `.${file.mime.split("/")[1]}` : /^\.[\w-]{1,12}$/.test(suffix) ? suffix : ""
          const path = join(attachmentDir, file.id + extension)
          await writeFile(path, file.bytes, { mode: 0o600, flag: "wx" })
          attachments.push({ ...file, path })
        }
      }
      const appendix = attachments.map(file => JSON.stringify({ name: file.name, path: file.path })).join("\n")
      const configured = { ...options, attachments, prompt: appendix ? `${prompt}\n\nLocal attachments for this message:\n${appendix}` : prompt }
      const server = await contextServer(boardAccess)
      signal.throwIfAborted()
      return await runCodex({
        ...configured, sandbox: executor.sandbox, model: executor.model, tempDir: codexTempDir,
        baseEnv,
        contextServer: server,
      })
    } finally {
      if (attachmentDir) await rm(attachmentDir, { recursive: true, force: true })
    }
  }
}
