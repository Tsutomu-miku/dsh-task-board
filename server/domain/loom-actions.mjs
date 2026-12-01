import { resolveWorkspace } from "../config.mjs"
import { assertUuid, BoardError, UUID_PATTERN } from "../errors.mjs"
import { builtinExecutorId } from "./executors.mjs"
import { containsPath } from "./workspaces.mjs"

const uuid = { type: "string", pattern: UUID_PATTERN.source.replace("a-f", "a-fA-F") }
const str = maxLength => ({ type: "string", minLength: 1, maxLength })
const column = { enum: ["todo", "blocked", "review", "done"] }
const executor = { type: "string", pattern: "^[a-z][a-z0-9._-]{1,31}$" }
const attemptSummary = run => ({
  id: run.id, status: run.status, started: run.started, finished: run.finished,
  error: run.error, output: run.output?.slice(-4000),
})

export function registerBoardActions(ctx, getBoard, defaultWorkdir, dispatch) {
  const cardFor = (board, id) => {
    const card = board.read().cards.find(card => card.id === assertUuid(id, "卡片编号"))
    if (!card) throw new BoardError(404, "找不到任务卡片。")
    return card
  }
  const assertAgentWorkspace = (actor, workdir) => {
    if (actor?.startsWith("agent:") && !containsPath(defaultWorkdir, resolveWorkspace(workdir)))
      throw new BoardError(403, "Agent 执行目录必须在看板的工作区内。")
  }
  const actions = [
    ["list_cards", "列出任务卡片", "read", {
      column: { enum: [...column.enum, "running"] }, query: str(240),
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }, [], (board, { column, query, limit = 30 }) => {
      const keyword = query?.trim().toLowerCase()
      return { cards: board.read().cards
        .filter(card => (!column || card.status === column) && (!keyword || card.title.toLowerCase().includes(keyword)))
        .slice(0, limit).map(card => ({
          id: card.id, title: card.title, column: card.status, executor: card.engine,
          latestRunStatus: card.runs[0]?.status ?? null,
          updatedAt: card.history.at(-1)?.at ?? card.created,
        })) }
    }],
    ["get_card", "读取任务卡片", "read", { cardId: uuid }, ["cardId"],
      (board, { cardId }) => {
        const card = cardFor(board, cardId)
        return { card: { ...card, runs: card.runs.slice(0, 5).map(attemptSummary) },
          delivery: board.delivery(card.id, null, true) }
      }],
    ["create_card", "创建任务卡片", "write", { title: str(120), prompt: str(16000), column, workdir: str(4096), executor }, ["title"],
      (board, input, actor) => {
        if (input.workdir) assertAgentWorkspace(actor, input.workdir)
        let card = board.act({ action: "create", title: input.title, prompt: input.prompt ?? input.title,
          workdir: input.workdir, engine: input.executor })
        if (input.column && input.column !== "todo") {
          card = board.act({ action: "move", id: card.id, from: "todo", status: input.column })
        }
        return { cardId: card.id, card }
      }],
    ["run_card", "运行任务卡片", "write", { cardId: uuid, message: str(16000), executor }, ["cardId"],
      (board, input, actor) => {
        const card = cardFor(board, input.cardId)
        const executorId = input.executor ? builtinExecutorId(input.executor) : card.executorId
        const selected = board.read().executors.find(item => item.id === executorId)
        if (actor?.startsWith("agent:")) {
          if (!selected || (selected.engine === "codex" || selected.sandbox) && selected.sandbox !== "read-only")
            throw new BoardError(403, "Agent 只能调度只读执行器。")
          assertAgentWorkspace(actor, selected.workdir ?? card.workdir)
          if (card.workspaceMode !== "shared")
            throw new BoardError(403, "Agent 只能调度现有共享工作区。")
        }
        const message = board.act({ action: "send", id: card.id, prompt: input.message ?? card.brief ?? card.prompt,
          executorId, mode: "queue" })
        const attempt = cardFor(board, card.id).runs.find(run => run.id === message.id)
        return { cardId: card.id, runId: message.id, status: attempt?.status ?? "queued" }
      }],
    ["get_run", "读取任务运行", "read", { cardId: uuid, runId: uuid }, ["cardId", "runId"],
      (board, { cardId, runId }) => {
        const card = cardFor(board, cardId)
        const id = assertUuid(runId, "运行编号")
        const run = card.runs.find(attempt => attempt.id === id)
        if (!run) {
          const queued = board.read().queue.find(message => message.id === id && message.cardId === card.id)
          if (!queued) throw new BoardError(404, "找不到这次运行。")
          return { runId: id, status: queued.error ? "failed" : "queued", error: queued.error }
        }
        const reply = board.conversation(card.id).replies.findLast(reply => reply.runId === id)
        return { ...attemptSummary(run), reply: reply?.text?.slice(-4000), delivery: board.delivery(card.id, id, true) }
      }],
  ]
  for (const [id, name, risk, properties, required, handle] of actions) {
    ctx.registerAction({
      id, name, description: name, risk, timeout_seconds: 10,
      input_schema: { type: "object", additionalProperties: false, properties, required },
      async handler({ input, actor }) {
        if (dispatch) return dispatch(id, input, actor)
        try {
          return { ok: true, summary: name, data: await handle(getBoard(), input, actor) }
        } catch (error) {
          if (error instanceof BoardError) return { ok: false, summary: error.message }
          throw error
        }
      },
    })
  }
}
