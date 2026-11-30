import { createFileRoute, Link } from "@tanstack/react-router"
import { MessageCircle, Pencil, Plus } from "lucide-react"
import { CharacterAvatar } from "~/client/components/agent-avatar"
import { ModelLogo } from "~/client/components/model-logo"
import { CardGridSkeleton } from "~/client/components/skeleton"
import { EntityCard, newEntityButton, Page, primaryCardAction, secondaryCardAction } from "~/client/components/ui"
import { useDex } from "~/client/lib/dex"
import { timeAgo } from "~/client/lib/format"
import { findModel } from "~/shared/models"

export const Route = createFileRoute("/_app/sidekicks/")({ component: CharactersPage })

function CharactersPage() {
  const { state } = useDex()
  const characters = state?.characters ?? []
  const sessions = new Map((state?.sessions ?? []).map((session) => [session.id, session]))

  return (
    <Page
      title="Sidekicks"
      width="max-w-3xl"
      info="Companions with a name, a personality, and one long conversation of their own, pinned in the sidebar. They remember you, and keep every tool Dex has."
      actions={
        <Link to="/sidekicks/$characterId" params={{ characterId: "new" }} className={newEntityButton}>
          <Plus className="size-4" /> New sidekick
        </Link>
      }
    >
      {!state ? (
        <CardGridSkeleton kind="character" />
      ) : characters.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-8 text-center">
          <p className="text-sm text-zinc-300">No sidekicks yet.</p>
          <p className="mt-1 text-sm text-zinc-500">Make a creative partner, a planner, a coach, or anyone you'd like to talk to.</p>
          <Link
            to="/sidekicks/$characterId"
            params={{ characterId: "new" }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-2 text-sm text-zinc-100 hover:bg-zinc-700"
          >
            <Plus className="size-4" /> Make one
          </Link>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {characters.map((character, index) => {
            const session = sessions.get(character.sessionId)
            return (
              <EntityCard
                key={character.id}
                index={index}
                avatar={<CharacterAvatar character={character} size={40} />}
                name={character.name}
                description={character.tagline || "A sidekick"}
                actions={
                  <>
                    <Link to="/chat/$sessionId" params={{ sessionId: character.sessionId }} className={primaryCardAction}>
                      <MessageCircle className="size-4" /> Talk
                    </Link>
                    <Link to="/sidekicks/$characterId" params={{ characterId: character.id }} className={secondaryCardAction}>
                      <Pencil className="size-3.5" /> Edit
                    </Link>
                  </>
                }
              >
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                  <span className="flex items-center gap-1">
                    <ModelLogo modelId={character.model} className="size-3.5" />
                    {findModel(character.model)?.name ?? character.model}
                  </span>
                  {session && <span>{session.updatedAt > session.createdAt + 1_000 ? `last talked ${timeAgo(session.updatedAt)}` : "new"}</span>}
                </div>
              </EntityCard>
            )
          })}
        </ul>
      )}
    </Page>
  )
}
