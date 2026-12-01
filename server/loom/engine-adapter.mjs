import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { validateModel } from "../domain/models.mjs"
import { RUN_PORT_ENV, RUN_TOKEN_ENV } from "../domain/run-callback.mjs"

const runMcp = fileURLToPath(new URL("../../dist/board-run-mcp.cjs", import.meta.url))

export function workspaceEngines(engines) {
  return engines.list().filter(engine => !engine.nodeId && engine.capabilities?.workspaceWrite)
}

export function boardModels(models, engine) {
  return models.map(model => ({
    ...model,
    id: engine === "dsh" && model.provider && model.id.startsWith(model.provider + "/")
      ? model.id.slice(model.provider.length + 1) : model.id,
    efforts: model.efforts ?? [],
  }))
}

export async function runBoardEngine(task, engine, engineCall, dataDir) {
  const { executor, signal, boardAccess, onEvent, onSession, onPreview, onUsage } = task
  const sandbox = executor.sandbox ?? "read-only"
  if (!engine || sandbox === "danger-full-access" && !engine.capabilities?.fullAccess)
    return { status: "failed", error: "执行器不可用或不支持所选权限。" }
  const model = executor.model
  if (model) validateModel(model, boardModels(await engineCall("models", { engine: engine.id }, signal), engine.id))
  const hasOutcomeTool = engine.capabilities?.customMcp === true
  const port = hasOutcomeTool ? await boardAccess?.port : undefined
  if (hasOutcomeTool && (!port || !boardAccess?.token)) throw new Error("无法启动本机看板回调。")
  signal.throwIfAborted()
  let attachmentDir
  try {
    if (task.attachments?.length) attachmentDir = await mkdtemp(join(dataDir, "engine-files-"))
    const attachments = []
    for (const file of task.attachments ?? []) {
      signal.throwIfAborted()
      const suffix = file.inline ? `.${file.mime.split("/")[1]}` : extname(file.name)
      const path = join(attachmentDir, file.id + (/^\.[\w-]{1,12}$/.test(suffix) ? suffix : ""))
      await writeFile(path, file.bytes, { mode: 0o600, flag: "wx" })
      attachments.push({ path, inline: file.inline && !!engine.capabilities.images, mime: file.mime, name: file.name })
    }
    let nativeId, lastOutput
    const result = await engineCall("run", { engine: engine.id, request: {
      prompt: [task.rolePrompt, task.prompt, !hasOutcomeTool && "The board outcome tool is unavailable. Report blockers and handoff notes in your final reply."].filter(Boolean).join("\n\n"),
      workdir: task.workdir, nativeSessionId: task.session, sandbox, attachments,
      model: engine.id === "dsh" && model?.provider ? `${model.provider}/${model.id}` : model?.id,
      reasoningEffort: model?.effort,
      ...(hasOutcomeTool && { mcpServers: { dsh_task_board: { command: process.execPath, args: [runMcp], required: true,
        env: { [RUN_TOKEN_ENV]: boardAccess.token, [RUN_PORT_ENV]: String(port) }, approveTools: ["board_set_outcome"] } } }),
    } }, signal, {
      onSession(id) { nativeId = id; onSession(id) },
      onPreview,
      onUsage,
      onEvent(kind, detail) {
        const text = typeof detail === "string" ? detail : JSON.stringify(detail)
        if (kind === "output") lastOutput = text
        onEvent(kind, text)
      },
    })
    if (signal.aborted) return { status: signal.reason === "shutdown" ? "interrupted" : "stopped" }
    if (result.nativeSessionId && result.nativeSessionId !== nativeId) onSession(result.nativeSessionId)
    if (result.text && result.text.trim() !== lastOutput?.trim()) onEvent("output", result.text)
    return { status: result.ok ? "succeeded" : "failed", output: result.text,
      error: result.ok ? undefined : result.errorMessage ?? result.errorCode ?? "引擎运行失败。" }
  } catch (error) {
    if (signal.aborted) return { status: signal.reason === "shutdown" ? "interrupted" : "stopped" }
    throw error
  } finally {
    if (attachmentDir) await rm(attachmentDir, { recursive: true, force: true })
  }
}
