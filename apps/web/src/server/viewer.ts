import { createServerFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import { env } from "cloudflare:workers"
import { viewerOrUnavailable } from "./active-session"

export interface Viewer {
  readonly id: string
  readonly login: string
  readonly name: string
  readonly avatarUrl: string | null
}

export interface ViewerResult {
  readonly viewer: Viewer | null
  /** The session couldn't be checked right now (the agent was restarting): `viewer` is null but nobody signed out. */
  readonly unavailable?: boolean
  readonly options: { readonly github: boolean; readonly devLogin: boolean; readonly password: boolean }
}

const readAuthOptions = (e: Env): ViewerResult["options"] => {
  const raw = e as unknown as Record<string, unknown>
  const devRaw = raw.DEV_LOGIN
  return {
    github: Boolean(raw.GITHUB_CLIENT_ID && raw.GITHUB_CLIENT_SECRET),
    devLogin: devRaw === true || String(devRaw ?? "").trim().toLowerCase() === "true",
    password: Boolean(raw.OWNER_PASSWORD)
  }
}

/** The signed-in user (if any, with a session that hasn't been revoked) and which sign-in methods this deployment offers. */
export const getViewer = createServerFn().handler(async (): Promise<ViewerResult> => {
  const checked = await viewerOrUnavailable(getRequest(), env)
  const options = readAuthOptions(env)
  if (checked === "unavailable") return { viewer: null, unavailable: true, options }
  return { viewer: checked && { id: checked.id, login: checked.login, name: checked.name, avatarUrl: checked.avatarUrl }, options }
})

/** This deployment's origin (e.g. https://trydex.dev), for absolute URLs in link previews. */
export const getSiteOrigin = createServerFn().handler(async (): Promise<string> => new URL(getRequest().url).origin)
