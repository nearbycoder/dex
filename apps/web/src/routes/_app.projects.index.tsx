import { createFileRoute, Link } from "@tanstack/react-router"
import { ChevronRight, FolderGit2, GitBranch, MessageSquarePlus, Pencil, Plus } from "lucide-react"
import { AgentAvatar } from "~/client/components/agent-avatar"
import { CardGridSkeleton } from "~/client/components/skeleton"
import { countSessionsBy, EntityCard, newEntityButton, Page, primaryCardAction, secondaryCardAction } from "~/client/components/ui"
import { useDex } from "~/client/lib/dex"
import { repoLabel } from "~/shared/projects"

export const Route = createFileRoute("/_app/projects/")({ component: ProjectsPage })

function ProjectsPage() {
  const { state } = useDex()
  const projects = state?.projects ?? []
  const chatCounts = countSessionsBy(state?.sessions, "projectId")

  return (
    <Page
      title="Projects"
      width="max-w-3xl"
      info="Repos and a setup script. Each chat on a project gets its own VM with everything cloned into ~/work."
      actions={
        <Link to="/projects/$projectId" params={{ projectId: "new" }} className={newEntityButton}>
          <Plus className="size-4" /> New project
        </Link>
      }
    >
      {state && !state.github.connected && (
        <Link
          to="/settings"
          className="flex items-center gap-2.5 rounded-xl border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200 hover:bg-amber-950/50"
        >
          <FolderGit2 className="size-4 shrink-0" />
          Connect GitHub to clone private repos and push
          <ChevronRight className="ml-auto size-4 shrink-0 opacity-70" />
        </Link>
      )}
      {!state ? (
        <CardGridSkeleton kind="project" />
      ) : projects.length === 0 ? (
        <p className="rounded-xl border border-dashed border-zinc-800 px-4 py-6 text-center text-sm text-zinc-500">
          No projects yet. Add your repos and a setup script, then start chats that are ready to work.
        </p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {projects.map((project, index) => (
            <EntityCard
              key={project.id}
              index={index}
              avatar={<AgentAvatar icon={project.icon} color={project.color} image={project.image} size={40} />}
              name={project.name}
              description={project.description || "Project"}
              actions={
                <>
                  <Link to="/chat" search={{ project: project.id }} className={primaryCardAction}>
                    <MessageSquarePlus className="size-4" /> Start chat
                  </Link>
                  <Link to="/projects/$projectId" params={{ projectId: project.id }} className={secondaryCardAction}>
                    <Pencil className="size-3.5" /> Edit
                  </Link>
                </>
              }
            >
              <ul className="mt-3 space-y-1 text-xs text-zinc-400">
                {project.repos.slice(0, 4).map((repo) => (
                  <li key={repo.dir} className="flex min-w-0 items-center gap-1.5">
                    <GitBranch className="size-3.5 shrink-0 text-zinc-600" />
                    <span className="truncate">{repoLabel(repo.url)}</span>
                    {repo.branch && <span className="shrink-0 text-zinc-600">{repo.branch}</span>}
                  </li>
                ))}
                {project.repos.length > 4 && <li className="text-zinc-600">+{project.repos.length - 4} more</li>}
                {project.repos.length === 0 && <li className="text-zinc-600">No repos</li>}
              </ul>
              <p className="mt-2 text-xs text-zinc-500">
                {project.setupScript.trim() ? "Setup script" : "No setup script"} · {chatCounts.get(project.id) ?? 0} chat
                {chatCounts.get(project.id) === 1 ? "" : "s"}
              </p>
            </EntityCard>
          ))}
        </ul>
      )}
    </Page>
  )
}
