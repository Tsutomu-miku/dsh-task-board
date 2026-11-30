import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { BOARD_RUN_TOOLS } from "../domain/collaboration.mjs"
import { callRunCallback, RUN_PORT_ENV, RUN_TOKEN_ENV } from "../domain/run-callback.mjs"

const token = process.env[RUN_TOKEN_ENV]
const port = Number(process.env[RUN_PORT_ENV])
delete process.env[RUN_TOKEN_ENV]
delete process.env[RUN_PORT_ENV]
if (!/^[a-f0-9]{64}$/.test(token ?? "") || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Missing task board run authorization")
}

const outcome = BOARD_RUN_TOOLS.find(tool => tool.name === "board_set_outcome")
const server = new Server({ name: "dsh-task-board-run", version: "1.0.0" }, { capabilities: { tools: {} } })
const closed = new AbortController()
server.onclose = () => closed.abort()
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [{ ...outcome, annotations: { readOnlyHint: false, openWorldHint: false } }],
}))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  try {
    if (params.name !== outcome.name) throw new Error("未知的看板工具。")
    const value = await callRunCallback(port, token, outcome.name, params.arguments ?? {},
      AbortSignal.any([signal, closed.signal, AbortSignal.timeout(10_000)]))
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value }
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] }
  }
})
void server.connect(new StdioServerTransport()).catch(() => { process.exitCode = 1 })
