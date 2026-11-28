import { createRoot } from "react-dom/client"
import { AppShell } from "./features/layout/AppShell"
import { setHostTransport } from "./shared/api/client"

interface LoomSdk {
  apiResponse(path: string, options?: { method?: "GET" | "POST"; body?: unknown }, signal?: AbortSignal): Promise<Response>
}

export function mount(container: HTMLElement, sdk: LoomSdk) {
  setHostTransport((path, init) => sdk.apiResponse(path, {
    method: init?.method === "POST" ? "POST" : "GET",
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  }, init?.signal ?? undefined))

  const style = document.createElement("link")
  style.rel = "stylesheet"
  style.href = new URL("./styles.css", import.meta.url).href
  document.head.append(style)

  container.classList.add("loom-task-board")
  const root = createRoot(container)
  root.render(<AppShell portalClass="loom-task-board" />)
  return () => {
    root.unmount()
    container.classList.remove("loom-task-board")
    style.remove()
    setHostTransport()
  }
}
