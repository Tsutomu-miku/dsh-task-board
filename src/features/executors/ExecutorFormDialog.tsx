import { useState, type FormEvent } from "react"
import { FolderOpen, Layers, Shield, SlidersHorizontal, Tag } from "lucide-react"
import { EngineAvatar } from "../../shared/components/engine-badge"
import { Alert, AlertDescription } from "../../shared/components/ui/alert"
import { Button } from "../../shared/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/components/ui/dialog"
import { Input } from "../../shared/components/ui/input"
import { Label } from "../../shared/components/ui/label"
import { Textarea } from "../../shared/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/components/ui/select"
import { ModelPicker } from "../../shared/components/model-picker"
import { useEnvironment } from "../../shared/hooks/use-environment"
import { ENGINES, SANDBOX_LABELS, type BoardSaveFn, type Engine, type Executor, type ModelSelection, type SandboxMode } from "../../shared/types/board"

export function ExecutorFormDialog({
  existing,
  defaultWorkdir,
  workspaceHost,
  onClose,
  save,
}: {
  existing?: Executor
  defaultWorkdir: string
  workspaceHost?: "wsl" | "local"
  onClose: () => void
  save: BoardSaveFn
}) {
  const [pickedEngine, setEngine] = useState<Engine>(existing?.engine ?? "")
  const [name, setName] = useState(existing?.name ?? "")
  const [workdir, setWorkdir] = useState(existing?.workdir ?? "")
  const [catalogWorkspace, setCatalogWorkspace] = useState<string | null>(existing?.workdir ?? null)
  const [model, setModel] = useState<ModelSelection | null>(existing?.model ?? null)
  const [preset, setPreset] = useState(existing?.preset ?? "default")
  const [sandbox, setSandbox] = useState<SandboxMode>(existing?.sandbox ?? "read-only")
  const [instructions, setInstructions] = useState(existing?.instructions ?? "")
  const [agentTools, setAgentTools] = useState(existing?.agentTools ?? false)
  const [timeout, setTimeoutMinutes] = useState(existing?.timeoutMs ? String(existing.timeoutMs / 60_000) : "")
  const [budget, setBudget] = useState(existing?.maxTokens?.toString() ?? "")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  const { environment, checking } = useEnvironment(catalogWorkspace)
  const presets = environment?.presets ?? []
  const unified = environment?.unifiedEngines === true
  const available = environment?.engines ?? (environment ? Object.entries(ENGINES).map(([id, name]) => ({ id, name: name ?? id, capabilities: undefined })) : [])
  const engine = pickedEngine || available[0]?.id || ""
  const descriptor = available.find(item => item.id === engine)
  const selectedOptions = engine && !descriptor ? [...available, { id: engine, name: ENGINES[engine] ?? engine }] : available

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (busy || !engine) return
    setBusy(true)
    setError("")
    try {
      await save({
        action: "save-executor",
        id: existing?.id,
        engine,
        name,
        workdir: workdir.trim(),
        preset: !unified && engine === "dsh" && preset !== "default" ? preset : null,
        sandbox: unified || engine === "codex" ? sandbox : null,
        model,
        instructions: instructions.trim() || null,
        agentTools,
        timeoutMs: timeout ? Math.round(Number(timeout) * 60_000) : null,
        maxTokens: budget ? Number(budget) : null,
      })
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? "编辑执行器" : "新增执行器"}</DialogTitle>
          <DialogDescription>新建会话将使用此处保存的模型、目录与运行配置。</DialogDescription>
        </DialogHeader>

        <form className="grid gap-4" onSubmit={handleSubmit}>
          <div className="grid gap-1.5">
            <Label htmlFor="executor-name">
              <Tag className="size-3.5 text-muted-foreground" aria-hidden="true" />
              名称
            </Label>
            <Input
              id="executor-name"
              placeholder="例如：Codex 代码审查"
              required
              maxLength={80}
              value={name}
              onChange={e => setName(e.target.value)}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="executor-engine">
              <Layers className="size-3.5 text-muted-foreground" aria-hidden="true" />
              引擎类型
            </Label>
            <Select
              value={engine}
              disabled={Boolean(existing) || !available.length}
              onValueChange={value => {
                setEngine(value as Engine)
                setSandbox("read-only")
                setModel(null)
              }}
            >
              <SelectTrigger id="executor-engine" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {selectedOptions.map(({ id, name }) => <SelectItem key={id} value={id}>
                  <span className="flex items-center gap-2"><EngineAvatar engine={id} size="xs" />{name}</span>
                </SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="executor-workdir">
              <FolderOpen className="size-3.5 text-muted-foreground" aria-hidden="true" />
              固定工作目录
              <span className="text-xs font-normal text-muted-foreground">（可选）</span>
            </Label>
            <Input
              id="executor-workdir"
              placeholder={`留空时使用卡片目录（默认：${defaultWorkdir}）`}
              value={workdir}
              onChange={e => setWorkdir(e.target.value)}
              onBlur={() => setCatalogWorkspace(workdir.trim() || null)}
            />
            {workspaceHost === "wsl" && (
              <p className="text-xs text-muted-foreground">支持 WSL 绝对路径或已挂载的 Windows 路径。</p>
            )}
          </div>

          {engine === "dsh" && !unified ? (
            <div className="grid gap-1.5">
              <Label htmlFor="executor-preset">
                <SlidersHorizontal className="size-3.5 text-muted-foreground" aria-hidden="true" />
                DSH 预设
              </Label>
              <Select value={preset} onValueChange={setPreset}>
                <SelectTrigger id="executor-preset" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">跟随 DSH 默认预设</SelectItem>
                  {preset !== "default" && !presets.some(row => row.id === preset) && (
                    <SelectItem value={preset} disabled>
                      {preset}（不可用）
                    </SelectItem>
                  )}
                  {presets.map(row => (
                    <SelectItem key={row.id} value={row.id} disabled={!row.available}>
                      {row.name ?? row.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (unified || engine === "codex") && (
            <div className="grid gap-1.5">
              <Label htmlFor="executor-sandbox">
                <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />
                沙箱权限
              </Label>
              <Select value={sandbox} onValueChange={value => setSandbox(value as SandboxMode)}>
                <SelectTrigger id="executor-sandbox" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read-only">只读（安全审查，禁止修改文件）</SelectItem>
                  <SelectItem value="workspace-write">可写工作区（允许编辑目录内文件）</SelectItem>
                  {(!unified || descriptor?.capabilities?.fullAccess || sandbox === "danger-full-access") &&
                    <SelectItem value="danger-full-access" disabled={unified && !descriptor?.capabilities?.fullAccess}>{SANDBOX_LABELS["danger-full-access"]}</SelectItem>}
                </SelectContent>
              </Select>
            </div>
          )}

          <ModelPicker
            id="executor-model"
            models={environment?.models[engine] ?? []}
            value={model}
            onChange={setModel}
            defaultLabel={`跟随 ${descriptor?.name ?? ENGINES[engine] ?? engine} 默认模型`}
            checking={checking}
          />
          <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">角色与运行限制</summary>
            <div className="mt-3 grid gap-3">
              <label className="grid gap-1.5 text-sm">角色指令<Textarea value={instructions} maxLength={16000} onChange={e => setInstructions(e.target.value)} /></label>
              {!unified && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={agentTools} onChange={e => setAgentTools(e.target.checked)} />允许自动交接给其他执行器</label>}
              <label className="grid gap-1.5 text-sm">运行超时（分钟，留空继承）<Input type="number" min="0.017" max="1440" step="any" value={timeout} onChange={e => setTimeoutMinutes(e.target.value)} /></label>
              <label className="grid gap-1.5 text-sm">单轮 Token 上限（0 为不限，留空继承）<Input type="number" min="0" max="100000000" value={budget} onChange={e => setBudget(e.target.value)} /></label>
            </div>
          </details>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy || !engine}>
              保存执行器
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
