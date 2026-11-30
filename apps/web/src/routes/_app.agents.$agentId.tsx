import { createFileRoute, Link, useNavigate } from "@tanstack/react-router"
import { ArrowLeft, Check, LoaderCircle, MessageSquarePlus, Trash2 } from "lucide-react"
import { AgentAvatar } from "~/client/components/agent-avatar"
import { McpServerChips } from "~/client/components/mcp-picker"
import { ModelPicker } from "~/client/components/model-picker"
import { EditorSkeleton } from "~/client/components/skeleton"
import { ColorPicker, EditorMissing, Field, FormBar, IconPicker, inputClass, useDraftEditor } from "~/client/components/ui"
import { VoicePicker } from "~/client/components/voice-picker"
import { useDex } from "~/client/lib/dex"
import type { AgentDraft } from "~/shared/agents"
import { DEFAULT_MODEL_ID, DEFAULT_THINKING } from "~/shared/models"
import { ask } from "~/client/components/confirm-dialog"
import { voiceOf } from "~/shared/voice"

export const Route = createFileRoute("/_app/agents/$agentId")({ component: AgentEditorPage })

const blank = (model: string, thinking: AgentDraft["thinking"]): AgentDraft => ({
  name: "",
  description: "",
  icon: "bot",
  color: "emerald",
  instructions: "",
  starter: "",
  model,
  thinking,
  mcpServers: [],
  maxTurns: null
})

/** Keyed by id: moving from one item (or “new”) to another starts a fresh draft instead of keeping the last one. */
function AgentEditorPage() {
  const { agentId } = Route.useParams()
  return <AgentEditor key={agentId} />
}

function AgentEditor() {
  const { agentId } = Route.useParams()
  const { state, stub } = useDex()
  const navigate = useNavigate()
  const isNew = agentId === "new"
  const existing = state?.agents.find((agent) => agent.id === agentId)
  const { draft, update, save, saving, saved, error } = useDraftEditor<AgentDraft>({
    ready: Boolean(state),
    isNew,
    existing,
    createBlank: () => blank(state!.settings.defaultModel ?? DEFAULT_MODEL_ID, state!.settings.defaultThinking ?? DEFAULT_THINKING),
    onSave: async (next) => {
      const result = await stub.saveAgent(next)
      if (isNew) await navigate({ to: "/agents/$agentId", params: { agentId: result.id }, replace: true })
      return result
    }
  })

  if (!state) return <EditorSkeleton kind="agent" />
  if (!isNew && !existing) return <EditorMissing what="agent" to="/agents" back="agents" />
  if (!draft) return null

  return (
    <div className="scrollbar-thin flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:pt-10">
        <Link to="/agents" className="mb-4 inline-flex items-center gap-1.5 text-sm text-zinc-500 hover:text-zinc-200">
          <ArrowLeft className="size-4" /> Agents
        </Link>

        {/* Live preview of how the agent appears on the Home Screen. */}
        <div className="mb-6 flex items-center gap-4">
          <AgentAvatar icon={draft.icon} color={draft.color} size={56} />
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-semibold tracking-tight">{draft.name || (isNew ? "New agent" : "Untitled")}</h1>
            <p className="truncate text-sm text-zinc-400">{draft.description || "Describe what this agent is for"}</p>
          </div>
        </div>

        <form
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <input value={draft.name} onChange={(event) => update({ name: event.target.value })} placeholder="PR Reviewer" maxLength={60} className={inputClass} required />
            </Field>
            <Field label="Description">
              <input
                value={draft.description}
                onChange={(event) => update({ description: event.target.value })}
                placeholder="Reviews pull requests for bugs"
                maxLength={200}
                className={inputClass}
              />
            </Field>
          </div>

          <Field as="div" label="Icon">
            <IconPicker value={draft.icon} onChange={(icon) => update({ icon })} />
          </Field>

          <Field as="div" label="Color">
            <ColorPicker value={draft.color} onChange={(color) => update({ color })} />
          </Field>

          <Field as="div" label="Voice" info="How this agent sounds on voice calls. Pick a Reverb preset or clone your own voice.">
            <VoicePicker
              voice={voiceOf({ id: existing?.id ?? draft.name, voice: draft.voice })}
              line={`Hi, I'm ${draft.name || "your agent"}. Ready whenever you are.`}
              onChange={(voice) => update({ voice })}
            />
          </Field>

          <Field as="div" label="Model and thinking" info="New chats with this agent start with these; you can still change them per chat.">
            <ModelPicker model={draft.model} thinking={draft.thinking} onChange={(value) => update(value)} />
          </Field>

          <Field as="div" label="MCP servers" info="Attached to new chats with this agent; you can still change them per chat.">
            {state.mcp.length === 0 ? (
              <p className="text-sm text-zinc-500">
                No MCP servers yet.{" "}
                <Link to="/mcp/$serverId" params={{ serverId: "new" }} className="text-emerald-400 hover:underline">
                  Connect one
                </Link>
              </p>
            ) : (
              <McpServerChips servers={state.mcp} selected={draft.mcpServers} onChange={(mcpServers) => update({ mcpServers })} />
            )}
          </Field>

          <Field label="Instructions" info="The agent's role and workflow, added to the system prompt of its chats. Edits apply to existing chats too.">
            <textarea
              value={draft.instructions}
              onChange={(event) => update({ instructions: event.target.value })}
              rows={10}
              placeholder={"You review pull requests like a careful senior engineer.\n1. …"}
              className={`${inputClass} font-mono text-[13px] leading-relaxed md:text-xs`}
            />
          </Field>

          <Field label="Starter prompt" info="Prefilled in the message box when you pick this agent.">
            <input
              value={draft.starter}
              onChange={(event) => update({ starter: event.target.value })}
              placeholder="Review https://github.com/OWNER/REPO/pull/"
              className={inputClass}
            />
          </Field>

          <Field
            label="Max tool turns per run"
            info="Optional guardrail capping how many tool-calling turns this agent can take per reply (1–100). Leave empty for no limit."
          >
            <input
              type="number"
              min={1}
              max={100}
              inputMode="numeric"
              value={draft.maxTurns ?? ""}
              onChange={(event) => {
                const raw = event.target.value.trim()
                if (!raw) return update({ maxTurns: null })
                const parsed = Number.parseInt(raw, 10)
                if (Number.isFinite(parsed)) update({ maxTurns: Math.min(100, Math.max(1, parsed)) })
              }}
              placeholder="Unlimited"
              className={`${inputClass} max-w-44`}
            />
          </Field>

          {error && <p className="text-sm text-red-400">{error}</p>}

          <FormBar>
            <button
              type="submit"
              disabled={saving || !draft.name.trim()}
              className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              {saving ? <LoaderCircle className="size-4 animate-spin" /> : saved ? <Check className="size-4" /> : null}
              {isNew ? "Create agent" : saved ? "Saved" : "Save"}
            </button>
            {!isNew && (
              <>
                <Link
                  to="/chat"
                  search={{ agent: agentId }}
                  className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-800"
                >
                  <MessageSquarePlus className="size-4" /> Start chat
                </Link>
                <button
                  type="button"
                  onClick={async () => {
                    if (!(await ask({ title: `Delete “${draft.name}”?`, body: "Its chats stay, as plain chats.", confirm: "Delete" }))) return
                    await stub.deleteAgent(agentId)
                    await navigate({ to: "/agents" })
                  }}
                  className="ml-auto flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-zinc-500 hover:text-red-400"
                >
                  <Trash2 className="size-4" /> Delete
                </button>
              </>
            )}
          </FormBar>
        </form>
      </div>
    </div>
  )
}
