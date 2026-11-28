import { createRoot } from "react-dom/client"
import { AppShell } from "./features/layout/AppShell"
import { setHostTransport } from "./shared/api/client"

type Theme = "dark" | "light"

interface LoomSdk {
  readonly theme: Theme
  onThemeChange(callback: (theme: Theme) => void): () => void
  apiResponse(path: string, options?: { method?: "GET" | "POST"; body?: unknown }, signal?: AbortSignal): Promise<Response>
}

export function mount(container: HTMLElement, sdk: LoomSdk) {
  setHostTransport((path, init) => sdk.apiResponse(path, {
    method: init?.method === "POST" ? "POST" : "GET",
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  }, init?.signal ?? undefined))

  const shadow = container.attachShadow({ mode: "open" })
  const style = document.createElement("link")
  style.rel = "stylesheet"
  style.href = new URL("./styles.css", import.meta.url).href
  const shell = document.createElement("div")
  shell.className = "loom-task-board"
  const applyTheme = (theme: Theme) => {
    shell.dataset.theme = theme
    shell.toggleAttribute("data-ds-dark-theme", theme === "dark")
  }
  applyTheme(sdk.theme)
  const unsubscribe = sdk.onThemeChange(applyTheme)

  const app = document.createElement("div")
  app.className = "loom-task-board-app"
  const portals = document.createElement("div")
  portals.className = "dsh-task-board loom-task-board-portals"
  shell.append(app, portals)
  shadow.append(style, shell)

  const root = createRoot(app)
  root.render(<AppShell portalContainer={portals} />)
  return () => {
    unsubscribe()
    root.unmount()
    shadow.replaceChildren()
    setHostTransport()
  }
}
