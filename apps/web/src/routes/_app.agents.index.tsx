import { createFileRoute, Link } from "@tanstack/react-router"
import { MessageSquarePlus, Pencil, Plus } from "lucide-react"
import { AgentAvatar } from "~/client/components/agent-avatar"
import { ModelLogo } from "~/client/components/model-logo"
import { CardGridSkeleton } from "~/client/components/skeleton"
import { countSessionsBy, EntityCard, newEntityButton, Page, primaryCardAction, secondaryCardAction } from "~/client/components/ui"
import { useDex } from "~/client/lib/dex"
import { findModel } from "~/shared/models"

export const Route = createFileRoute("/_app/agents/")({ component: AgentsPage })

function AgentsPage() {
  const { state } = useDex()
  const agents = state?.agents ?? []
  const chatCounts = countSessionsBy(state?.sessions, "agentId")

  return (
    <Page
      title="Agents"
      width="max-w-3xl"
      info="Presets for a job: instructions, a model, a thinking level, and MCP servers. Pick one when starting a chat."
      actions={
        <Link to="/agents/$agentId" params={{ agentId: "new" }} className={newEntityButton}>
          <Plus className="size-4" /> New agent
        </Link>
      }
    >
      {!state ? (
        <CardGridSkeleton kind="agent" />
      ) : agents.length === 0 ? (
        <p className="text-sm text-zinc-500">No agents yet.</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {agents.map((agent, index) => (
            <EntityCard
              key={agent.id}
              index={index}
              avatar={<AgentAvatar icon={agent.icon} color={agent.color} size={40} />}
              name={agent.name}
              description={agent.description || "Custom agent"}
              actions={
                <>
                  <Link to="/chat" search={{ agent: agent.id }} className={primaryCardAction}>
                    <MessageSquarePlus className="size-4" /> Start chat
                  </Link>
                  <Link to="/agents/$agentId" params={{ agentId: agent.id }} className={secondaryCardAction}>
                    <Pencil className="size-3.5" /> Edit
                  </Link>
                </>
              }
            >
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                <span className="flex items-center gap-1">
                  <ModelLogo modelId={agent.model} className="size-3.5" />
                  {findModel(agent.model)?.name ?? agent.model}
                </span>
                <span>thinking {agent.thinking}</span>
                <span>
                  {chatCounts.get(agent.id) ?? 0} chat{chatCounts.get(agent.id) === 1 ? "" : "s"}
                </span>
              </div>
            </EntityCard>
          ))}
        </ul>
      )}
    </Page>
  )
}
