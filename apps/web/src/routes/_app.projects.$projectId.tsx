import { createFileRoute, Link, useNavigate } from "@tanstack/react-router"
import { ArrowLeft, Ban, Check, LoaderCircle, MessageSquarePlus, Plus, Search, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import { AgentAvatar } from "~/client/components/agent-avatar"
import { RepoCard, RepoSheet } from "~/client/components/repo-picker"
import { EditorSkeleton } from "~/client/components/skeleton"
import { ColorPicker, EditorMissing, Field, FormBar, IconPicker, inputClass, useDraftEditor } from "~/client/components/ui"
import { useDex } from "~/client/lib/dex"
import { githubFullName, normalizeRepoUrl, type ProjectDraft, type ProjectImageCandidate, type ProjectRepo, repoLabel } from "~/shared/projects"
import { VM_SIZES, type VmSize } from "~/shared/protocol"
import { ask } from "~/client/components/confirm-dialog"

export const Route = createFileRoute("/_app/projects/$projectId")({ component: ProjectEditorPage })

const blank: ProjectDraft = {
  name: "",
  description: "",
  icon: "briefcase",
  color: "sky",
  repos: [],
  setupScript: "",
  instructions: "",
  starter: "",
  vmSize: null
}

/** Under the repo list: why private repos might be missing, and the fix. */
function GitHubNote() {
  const { state } = useDex()
  const github = state?.github
  if (!github) return null
  if (github.connected && github.expired) {
    return (
      <p className="text-xs text-amber-300/90">
        GitHub stopped accepting your connection, so private repos won't clone.{" "}
        {github.via === "oauth" ? (
          <a href="/auth/github/connect" className="font-medium underline">
            Reconnect
          </a>
        ) : (
          <Link to="/settings" className="font-medium underline">
            Replace the token
          </Link>
        )}
      </p>
    )
  }
  if (!github.connected) {
    return (
      <p className="text-xs text-zinc-500">
        Public repos only until you{" "}
        <Link to="/settings" className="text-zinc-300 underline">
          connect GitHub
        </Link>
        .
      </p>
    )
  }
  return null
}

/**
 * The project's picture: favicons, app icons, and logos found in its first GitHub repo, or the owner's avatar, shown
 * instead of the icon. Looked up on its own when the project has a repo and no picture yet; otherwise on request.
 */
function ProjectPicture({ draft, onChange }: { draft: ProjectDraft; onChange: (image: string | null) => void }) {
  const { stub } = useDex()
  const repo = draft.repos.map((entry) => githubFullName(normalizeRepoUrl(entry.url) ?? "")).find((name): name is string => Boolean(name))
  const [found, setFound] = useState<{ repo: string; candidates: ProjectImageCandidate[] } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const look = async (name: string) => {
    setLoading(true)
    setError(null)
    try {
      const candidates = await stub.projectImageCandidates(name)
      setFound((current) => (repo === name || !current ? { repo: name, candidates } : current))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (repo && !draft.image && found?.repo !== repo) void look(repo)
    // Only when the repo changes; picking a picture shouldn't search again.
  }, [repo])

  if (!repo) return <p className="text-xs text-zinc-500">Add a GitHub repo to use its favicon or logo.</p>
  const candidates = found?.repo === repo ? found.candidates : []
  const tile = "flex size-12 items-center justify-center rounded-xl border p-2 transition"
  const selectedTile = "border-emerald-500 bg-emerald-950/40"
  const idleTile = "border-zinc-800 bg-zinc-900 hover:border-zinc-700"
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" title="No picture: the icon below" aria-pressed={!draft.image} onClick={() => onChange(null)} className={`${tile} ${!draft.image ? selectedTile : idleTile}`}>
          <Ban className="size-4 text-zinc-500" />
        </button>
        {draft.image && !candidates.some((candidate) => candidate.dataUrl === draft.image) && (
          <span title="Current picture" className={`${tile} ${selectedTile}`}>
            <img src={draft.image} alt="" className="size-full object-contain" />
          </span>
        )}
        {candidates.map((candidate) => {
          const selected = draft.image === candidate.dataUrl
          return (
            <button
              key={candidate.path}
              type="button"
              title={candidate.path === "avatar" ? `${repo.split("/")[0]}'s GitHub avatar` : candidate.path}
              aria-pressed={selected}
              onClick={() => onChange(candidate.dataUrl)}
              className={`${tile} ${selected ? selectedTile : idleTile}`}
            >
              <img src={candidate.dataUrl} alt={candidate.path} className={`size-full object-contain ${candidate.path === "avatar" ? "rounded-md" : ""}`} />
            </button>
          )
        })}
        {loading ? (
          <span className="flex items-center gap-1.5 px-1 text-xs text-zinc-500">
            <LoaderCircle className="size-3.5 animate-spin" /> Looking in {repo}…
          </span>
        ) : (
          found?.repo !== repo && (
            <button type="button" onClick={() => void look(repo)} className="flex items-center gap-1.5 rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-300 hover:border-zinc-700">
              <Search className="size-3.5" /> Find in {repo}
            </button>
          )
        )}
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {found?.repo === repo && !loading && (
        <p className="text-xs text-zinc-500">{candidates.length ? `From ${repo}. Hover a picture for its file.` : `No favicon or logo found in ${repo}.`}</p>
      )}
    </div>
  )
}

/** Keyed by id: moving from one item (or “new”) to another starts a fresh draft instead of keeping the last one. */
function ProjectEditorPage() {
  const { projectId } = Route.useParams()
  return <ProjectEditor key={projectId} />
}

function ProjectEditor() {
  const { projectId } = Route.useParams()
  const { state, stub } = useDex()
  const navigate = useNavigate()
  const isNew = projectId === "new"
  const existing = state?.projects.find((project) => project.id === projectId)
  // The repo sheet: adding one (index null) or editing the repo at index.
  const [sheet, setSheet] = useState<{ index: number | null } | null>(null)
  const { draft, update, save, saving, saved, error } = useDraftEditor<ProjectDraft>({
    ready: Boolean(state),
    isNew,
    existing,
    createBlank: () => blank,
    onSave: async (next) => {
      const result = await stub.saveProject(next)
      if (isNew) await navigate({ to: "/projects/$projectId", params: { projectId: result.id }, replace: true })
      return result
    }
  })

  if (!state) return <EditorSkeleton kind="project" />
  if (!isNew && !existing) return <EditorMissing what="project" to="/projects" back="projects" />
  if (!draft) return null

  return (
    <div className="scrollbar-thin flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:pt-10">
        <Link to="/projects" className="mb-4 inline-flex items-center gap-1.5 text-sm text-zinc-500 hover:text-zinc-200">
          <ArrowLeft className="size-4" /> Projects
        </Link>

        <div className="mb-6 flex items-center gap-4">
          <AgentAvatar icon={draft.icon} color={draft.color} image={draft.image} size={56} />
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-semibold tracking-tight">{draft.name || (isNew ? "New project" : "Untitled")}</h1>
            <p className="truncate text-sm text-zinc-400">{draft.description || "What this project is"}</p>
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
            <label className="block">
              <span className="text-sm font-medium text-zinc-200">Name</span>
              <input value={draft.name} onChange={(event) => update({ name: event.target.value })} placeholder="Dex" maxLength={60} required className={`${inputClass} mt-2`} />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-zinc-200">Description</span>
              <input
                value={draft.description}
                onChange={(event) => update({ description: event.target.value })}
                placeholder="Agent harness on Cloudflare"
                maxLength={200}
                className={`${inputClass} mt-2`}
              />
            </label>
          </div>

          <Field as="div" label="Repositories" info="Cloned into ~/work/<folder> on each chat's VM. Add your GitHub repos (private and org ones included), any public repo, or a git URL.">
            <div className="space-y-2">
              {draft.repos
                .map((repo, index) => ({ repo, index }))
                .filter(({ repo }) => repo.url.trim())
                .map(({ repo, index }) => (
                  <RepoCard
                    key={`${repo.url}:${index}`}
                    repo={repo}
                    onEdit={() => setSheet({ index })}
                    onRemove={() => update({ repos: draft.repos.filter((_, i) => i !== index) })}
                  />
                ))}
              <button
                type="button"
                onClick={() => setSheet({ index: null })}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-700 py-3 text-sm text-zinc-300 hover:border-zinc-500 hover:bg-zinc-900/50 hover:text-zinc-100"
              >
                <Plus className="size-4" /> Add repository
              </button>
              <GitHubNote />
            </div>
          </Field>
          {sheet && (
            <RepoSheet
              editing={sheet.index === null ? null : (draft.repos[sheet.index] ?? null)}
              existing={new Set(draft.repos.map((repo) => repoLabel(repo.url).toLowerCase()))}
              onClose={() => setSheet(null)}
              onSave={(repo: ProjectRepo) => {
                update({ repos: sheet.index === null ? [...draft.repos, repo] : draft.repos.map((each, i) => (i === sheet.index ? repo : each)) })
                setSheet(null)
              }}
            />
          )}

          <Field
            as="div"
            label="Setup script"
            info={
              <>
                Bash, run once in ~/work after cloning each new VM, with <code>set -e</code>. It can run for up to 30 minutes; its log is
                ~/work/.dex/setup.log. Changes apply to new VMs; on an existing one, use “Re-run setup” on its Machine page.
              </>
            }
          >
            <textarea
              value={draft.setupScript}
              onChange={(event) => update({ setupScript: event.target.value })}
              rows={6}
              spellCheck={false}
              placeholder={"cd my-app\nnpm ci\ncp .env.example .env"}
              className={`${inputClass} font-mono text-[13px] leading-relaxed md:text-xs`}
            />
          </Field>

          <Field as="div" label="Notes for Dex" info="Architecture, conventions, how to run and test. Added to the system prompt of this project's chats.">
            <textarea
              value={draft.instructions}
              onChange={(event) => update({ instructions: event.target.value })}
              rows={5}
              placeholder={"TypeScript monorepo. Run `npm test` before committing.\nPRs go against main."}
              className={`${inputClass} text-[13px] leading-relaxed md:text-sm`}
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field as="div" label="Starter prompt" info="Prefilled when you pick the project.">
              <input value={draft.starter} onChange={(event) => update({ starter: event.target.value })} placeholder="In my-app, " className={inputClass} />
            </Field>
            <Field as="div" label="VM size" info="For this project's chats.">
              <select
                value={draft.vmSize ?? ""}
                onChange={(event) => update({ vmSize: (event.target.value || null) as VmSize | null })}
                className={inputClass}
              >
                <option value="">Default ({state.settings.vmSize})</option>
                {VM_SIZES.map((size) => (
                  <option key={size.id} value={size.id}>
                    {size.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <Field as="div" label="Picture" info="A favicon or logo from the project's repo, shown instead of the icon.">
            <ProjectPicture draft={draft} onChange={(image) => update({ image })} />
          </Field>

          <Field as="div" label="Icon">
            <IconPicker value={draft.icon} onChange={(icon) => update({ icon })} />
          </Field>

          <Field as="div" label="Color">
            <ColorPicker value={draft.color} onChange={(color) => update({ color })} />
          </Field>

          {error && <p className="text-sm break-words text-red-400">{error}</p>}

          <FormBar>
            <button
              type="submit"
              disabled={saving || !draft.name.trim()}
              className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              {saving ? <LoaderCircle className="size-4 animate-spin" /> : saved ? <Check className="size-4" /> : null}
              {isNew ? "Create project" : saved ? "Saved" : "Save"}
            </button>
            {!isNew && (
              <>
                <Link
                  to="/chat"
                  search={{ project: projectId }}
                  className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-800"
                >
                  <MessageSquarePlus className="size-4" /> Start chat
                </Link>
                <button
                  type="button"
                  onClick={async () => {
                    if (!(await ask({ title: `Delete “${draft.name}”?`, body: "Its chats and their VMs stay.", confirm: "Delete" }))) return
                    await stub.deleteProject(projectId)
                    await navigate({ to: "/projects" })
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
