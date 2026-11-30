import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { EntryRecord } from "@earendil-works/pi-durable"
import type { AttachedFile } from "./attachments"
import { type AccessState, NO_ACCESS } from "./access"
import type { AgentProfile } from "./agents"
import type { CharacterProfile } from "./characters"
import type { McpServerInfo } from "./mcp"
import type { ChatArtifact } from "./media"
import type { SkillInfo } from "./skills"
import type { PushStatus } from "./notifications"
import type { ProjectProfile } from "./projects"
import type { SpaceProfile } from "./spaces"
import type { ThinkingLevel } from "./models"
import type { CustomVoiceSummary } from "./voice"
import type { WebhookInfo } from "./webhooks"

/** Durable Object binding / class name; the client addresses it as `DexAgent`. */
export const AGENT_CLASS = "DexAgent"

export interface SessionMeta {
  readonly id: string
  readonly title: string
  readonly model: string
  readonly thinking: ThinkingLevel
  readonly createdAt: number
  readonly updatedAt: number
  readonly busy: boolean
  /** The custom agent this chat was started with, if any. */
  readonly agentId: string | null
  /** MCP servers whose tools this chat can use. */
  readonly mcpServers: ReadonlyArray<string>
  /** The project this chat works on, if any: its repos are cloned on the chat's VM. */
  readonly projectId: string | null
  /** The character this is a conversation with, if any: it lives under them, not in the chat list. */
  readonly characterId: string | null
  /** A reply came in since you last looked at it. Missing from older agents. */
  readonly unread?: boolean
  /** The latest reply, shortened (for lists, widgets, and notifications). */
  readonly lastReply?: string | null
  /** When the latest reply finished. */
  readonly repliedAt?: number | null
  /** No push notifications for this chat. */
  readonly muted: boolean
  /**
   * The space this chat belongs to, if any: its coordinator (the space's `sessionId`) or one of its threads. Space
   * chats live under their space, not in the chat list. Missing from older agents.
   */
  readonly spaceId?: string | null
  /** Its latest reply ended with a problem (a failed model request). Missing from older agents. */
  readonly failed?: boolean
  /** When you settled it (done for now): it sits under Settled until something new happens in it. */
  readonly settledAt: number | null
  /** Hidden under Snoozed until then; it comes back (with a notification) at that time. */
  readonly snoozedUntil: number | null
  /** The saved VPN (DexState.vpns) its VMs' browser goes through, if any. Missing from older agents. */
  readonly vpnId?: string | null
}

export interface VpnInfo {
  readonly id: string
  readonly name: string
  /** The server it connects to (host:port), to tell configs apart. */
  readonly endpoint: string
  readonly updatedAt: number
}

export interface GitHubStatus {
  readonly connected: boolean
  readonly login: string | null
  /** How it was connected: "Connect with GitHub" (OAuth) or a pasted token. */
  readonly via?: "oauth" | "token" | null
  /** This deployment has a GitHub OAuth app, so "Connect with GitHub" is offered. */
  readonly oauthAvailable?: boolean
  /** GitHub stopped accepting the saved token (revoked, expired, or the app's access removed): reconnect it. */
  readonly expired?: boolean
  /** When it stopped (ms) and what Dex was doing when GitHub turned it down. */
  readonly expiredAt?: number | null
  readonly expiredReason?: string | null
  /** The token expires every eight hours and Dex renews it (the OAuth app has expiring tokens on). */
  readonly renews?: boolean
}

export interface BoatStatus {
  readonly connected: boolean
  /** `user`: an account or API key this user connected. `server`: the deployment's BOAT_API_KEY, which only its owner uses. */
  readonly source: "user" | "server" | null
  readonly keyHint: string | null
  /** How a user connection was set up: "Sign in with boat.dev" (OAuth) or a pasted API key. */
  readonly via?: "oauth" | "key" | null
  /** Account label from boat.dev `/api/v1/me` for OAuth connections (email, handle, or name). */
  readonly account?: string | null
  /** This deployment has a boat.dev OAuth app (`BOAT_CLIENT_ID`), so "Sign in with boat.dev" is offered. */
  readonly oauthAvailable?: boolean
  /** boat.dev stopped accepting the OAuth connection (revoked or expired): reconnect it. */
  readonly expired?: boolean
  readonly expiredAt?: number | null
  readonly expiredReason?: string | null
}

export interface ClineStatus {
  readonly connected: boolean
  /** `user`: a key this user connected. `server`: the deployment's key (CLINE_API_KEY, shared; OPENCODE_API_KEY, its owner's). */
  readonly source: "user" | "server" | null
  readonly keyHint: string | null
  readonly verifiedAt: number | null
}

export interface DexSettings {
  readonly defaultModel: string
  readonly defaultThinking: ThinkingLevel
  /** Appended to the system prompt of every chat. */
  readonly instructions: string
  readonly vmSize: VmSize
  /** The VM stops (keeping its disk) after this many minutes with no commands running and no one in control. */
  readonly vmMinutes: number
  /** Default Reverb voice (preset id or custom cloned voice id) for voice calls in chats without a sidekick/agent voice. */
  readonly defaultVoice?: string | null
}

export type VmSize = "small" | "default" | "large"

export const VM_SIZES: ReadonlyArray<{ readonly id: VmSize; readonly label: string }> = [
  { id: "small", label: "Small · 2 vCPU · 4 GB" },
  { id: "default", label: "Default · 4 vCPU · 8 GB" },
  { id: "large", label: "Large · 8 vCPU · 16 GB" }
]

export type VmStatus = "none" | "starting" | "running" | "stopping" | "stopped" | "error"

/** Preparing a new VM: GitHub sign-in, then the project's repos and setup script. */
export interface VmSetup {
  readonly status: "none" | "running" | "done" | "error"
  /** What it is doing now, or the step that failed. */
  readonly step: string | null
  readonly error: string | null
}

export const NO_SETUP: VmSetup = { status: "none", step: null, error: null }

/** The VM key of the one VM that existed before VMs were per chat. */
export const SHARED_VM = "shared"

/** The VM key of the VM that runs local (stdio) MCP servers for every chat. */
export const MCP_VM = "mcp-host"

/**
 * How many VMs one chat can run. A chat's first VM has the chat's id as its key; the rest are `<chat id>~2` to
 * `<chat id>~10`, so the agent can work on several machines (and browsers) at once.
 */
export const MAX_VMS_PER_CHAT = 10
const VM_NUMBER = /^(.+)~([2-9]|10)$/

/** The key of a chat's VM number `n` (1 is its first, keyed by the chat id). */
export const vmKeyFor = (chatId: string, n = 1) => (n <= 1 ? chatId : `${chatId}~${n}`)

/** The chat a VM key belongs to (for `shared` and `mcp-host`, the key itself). */
export const chatOfVm = (key: string) => VM_NUMBER.exec(key)?.[1] ?? key

/** Which of its chat's VMs a key is: 1 for the chat's first. */
export const vmNumber = (key: string) => Number(VM_NUMBER.exec(key)?.[2] ?? 1)

export interface VmInfo {
  /** Its chat's id (see vmKeyFor: `<chat id>~N` for a chat's further VMs), or `shared` for the VM from before VMs were per chat. */
  readonly key: string
  /** boat.dev sandbox id. */
  readonly id: string | null
  readonly status: VmStatus
  readonly size: string | null
  readonly archiveAfter: string | null
  readonly error: string | null
  /** Last time a command, file action, or user control touched the VM. */
  readonly lastActiveAt: number | null
  /** Something is running on the VM right now, so it will not idle-stop. */
  readonly busy: boolean
  readonly setup: VmSetup
}

/** One thing done on the VM, by the agent or the user, shown live on the Machine page. */
export interface VmActivity {
  readonly id: number
  readonly at: number
  readonly actor: "agent" | "user" | "system"
  readonly kind: "exec" | "spawn" | "file" | "port" | "screenshot" | "lifecycle"
  readonly title: string
  readonly status: "running" | "done" | "error"
  readonly exitCode: number | null
  readonly output: string
}

export const noVm = (key: string): VmInfo => ({
  key,
  id: null,
  status: "none",
  size: null,
  archiveAfter: null,
  error: null,
  lastActiveAt: null,
  busy: false,
  setup: NO_SETUP
})

/** Which model subscriptions this user can run on (see usableModel in shared/models.ts). */
export const connectedProviders = (state: Pick<DexState, "cline" | "opencode" | "chatgpt" | "commandcode" | "openrouter">) => ({
  clinepass: state.cline.connected,
  "opencode-go": state.opencode.connected,
  chatgpt: state.chatgpt?.connected ?? false,
  commandcode: state.commandcode?.connected ?? false,
  openrouter: state.openrouter?.connected ?? false
})

/** Fills fields an agent saved before they existed, so older state never breaks the UI. */
export const withStateDefaults = (state: DexState): DexState => ({
  ...state,
  vms: (state.vms ?? []).map((vm) => ({ ...noVm(vm.key), ...vm })),
  vmConfigured: state.vmConfigured ?? false,
  boat: state.boat ?? { connected: false, source: null, keyHint: null },
  opencode: state.opencode ?? { connected: false, source: null, keyHint: null, verifiedAt: null },
  chatgpt: state.chatgpt ?? { connected: false, source: null, keyHint: null, verifiedAt: null },
  commandcode: state.commandcode ?? { connected: false, source: null, keyHint: null, verifiedAt: null },
  openrouter: state.openrouter ?? { connected: false, source: null, keyHint: null, verifiedAt: null },
  projects: state.projects ?? [],
  github: state.github ?? { connected: false, login: null },
  push: state.push ?? { configured: false, publicKey: null, devices: [] },
  agents: (state.agents ?? []).map((agent) => ({ ...agent, mcpServers: agent.mcpServers ?? [] })),
  characters: state.characters ?? [],
  spaces: state.spaces ?? [],
  voices: state.voices ?? [],
  mcp: state.mcp ?? [],
  access: state.access ?? NO_ACCESS,
  skills: state.skills ?? [],
  secrets: state.secrets ?? [],
  sessions: state.sessions.map((session) => ({
    ...session,
    agentId: session.agentId ?? null,
    mcpServers: session.mcpServers ?? [],
    projectId: session.projectId ?? null,
    characterId: session.characterId ?? null,
    spaceId: session.spaceId ?? null,
    failed: session.failed ?? false,
    muted: session.muted ?? false,
    settledAt: session.settledAt ?? null,
    snoozedUntil: session.snoozedUntil ?? null
  })),
  settings: { ...state.settings, vmSize: state.settings.vmSize ?? "small", vmMinutes: state.settings.vmMinutes ?? 5 }
})

/** Synced to every connected client through the Agents SDK state channel. Never put secrets here. */
/** A helper agent a chat started on one of its VMs (vm_agents): one task, run in the background, reported back. */
export interface VmHelperInfo {
  readonly chatId: string
  /** Its VM's number in the chat (the VM's key is vmKeyFor(chatId, vm)). */
  readonly vm: number
  readonly status: "working" | "finished" | "stopped"
  /** The start of its latest instructions. */
  readonly task: string
  readonly startedAt: number
  readonly endedAt: number | null
}

export interface DexState {
  readonly cline: ClineStatus
  /** The OpenCode Go key models with the opencode-go provider run on (same shape as ClinePass's). */
  readonly opencode: ClineStatus
  /**
   * The ChatGPT plan models with the chatgpt provider run on, through Sign in with ChatGPT (same shape; `keyHint` is
   * the account's email). Missing in state an older agent saved.
   */
  readonly chatgpt: ClineStatus
  /** The Command Code key models with the commandcode provider run on (same shape). Missing in state an older agent saved. */
  readonly commandcode: ClineStatus
  /** The OpenRouter key its free models run on (same shape). Missing in state an older agent saved. */
  readonly openrouter: ClineStatus
  /** Whose boat.dev account this user's VMs run on. */
  readonly boat: BoatStatus
  readonly settings: DexSettings
  readonly sessions: ReadonlyArray<SessionMeta>
  /** VMs that exist (running or stopped with a saved disk), one per chat that has used one. */
  readonly vms: ReadonlyArray<VmInfo>
  /** Whether this deployment has a boat.dev key. */
  readonly vmConfigured: boolean
  readonly projects: ReadonlyArray<ProjectProfile>
  readonly github: GitHubStatus
  readonly push: PushStatus
  readonly agents: ReadonlyArray<AgentProfile>
  /** Characters, pinned in the sidebar, each with a conversation of their own. Missing in state an older agent saved. */
  readonly characters: ReadonlyArray<CharacterProfile>
  /** Spaces, in the sidebar, each a coordinator chat with threads of its own. Missing in state an older agent saved. */
  readonly spaces?: ReadonlyArray<SpaceProfile>
  /** User-cloned Reverb voices (metadata only; codec codes load via getVoice / /api/voice/custom/<id>). Missing from older agents. */
  readonly voices?: ReadonlyArray<CustomVoiceSummary>
  /** Helper agents (vm_agents) working on chats' VMs, the newest per VM. Absent from agents before them. */
  readonly vmHelpers?: ReadonlyArray<VmHelperInfo>
  readonly mcp: ReadonlyArray<McpServerInfo>
  /** MCP access tokens, the audit log of app operations, and admin operations waiting for confirmation. */
  readonly access: AccessState
  /** Saved secrets (Settings → Secrets): names and notes only, never values. */
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly note: string; readonly updatedAt: number }>
  /** Saved VPNs (Secrets page) a chat's VM browser can go through: names and servers only, never keys. Missing from older agents. */
  readonly vpns?: ReadonlyArray<VpnInfo>
  /** Installed skills (without their instructions). */
  readonly skills: ReadonlyArray<SkillInfo>
  /** Signed inbound webhooks that route external events into chats, spaces, or agents. Missing from older agents. */
  readonly webhooks?: ReadonlyArray<WebhookInfo>
  /** The build the agent is running (ISO time it was built): tells a deploy apart from a stale instance. */
  readonly build?: string
  /** The model list the agent last looked up (the list itself comes from `modelCatalog()` when `version` changes). */
  readonly models?: { readonly version: string; readonly updatedAt: number }
}

export interface WorkspaceFile {
  readonly path: string
  readonly size: number
  readonly mtime: number
}

export interface ScheduledPrompt {
  readonly id: string
  readonly prompt: string
  readonly sessionId: string | null
  readonly when: string
  readonly cron: string | null
}

/** A ChatGPT sign-in started: the page to approve on. Approving lands on a 127.0.0.1 address to paste back. */
export type ChatGPTSignInStart = { readonly url: string; readonly redirectUri: string }

export type ConnectClineResult = { readonly ok: true; readonly note?: string } | { readonly ok: false; readonly error: string }

/** Messages the browser sends over the agent WebSocket, beside RPC calls. */
export type ClientMessage =
  | { readonly type: "dex.subscribe"; readonly sessionId: string }
  | { readonly type: "dex.unsubscribe" }
  /** Sent periodically: re-opens the event stream if the object was evicted since. */
  | { readonly type: "dex.ping"; readonly sessionId: string | null }
  /** Whether Dex is visible on this connection, and which chat it shows; notifications skip what you're looking at. */
  | { readonly type: "dex.presence"; readonly visible: boolean; readonly sessionId: string | null }

/** A message waiting for its chat to finish the current run. */
export interface QueuedMessage {
  readonly id: string
  readonly text: string
  readonly createdAt: number
  /** The files sent with it (names and types only). */
  readonly attachments?: ReadonlyArray<AttachedFile>
}

/** A running tool slot carried in a chat's initial snapshot. */
export interface SnapshotToolSlot {
  readonly callId: string
  readonly name: string
  readonly status: "pending" | "running" | "done"
  readonly output?: string
  readonly details?: unknown
}

/** Chat state snapshot sent in `dex.snapshot` (and snapshot recovery events). */
export interface SnapshotEvent {
  readonly type: "snapshot"
  readonly entries: ReadonlyArray<EntryRecord>
  readonly run?: unknown
  readonly generation?: {
    readonly message?: AssistantMessage
    readonly retry?: { readonly at: number; readonly error: string }
  }
  readonly tools: ReadonlyArray<SnapshotToolSlot>
  readonly inbox: ReadonlyArray<unknown>
}

export type MessageChange =
  | { readonly type: "message"; readonly message: AssistantMessage }
  | { readonly type: "text_start"; readonly contentIndex: number; readonly block: AssistantMessage["content"][number] }
  | { readonly type: "thinking_start"; readonly contentIndex: number; readonly block: AssistantMessage["content"][number] }
  | { readonly type: "toolcall_start"; readonly contentIndex: number; readonly block: AssistantMessage["content"][number] }
  | { readonly type: "block"; readonly contentIndex: number; readonly block: AssistantMessage["content"][number] }
  | { readonly type: "text_delta"; readonly contentIndex: number; readonly delta: string }
  | { readonly type: "thinking_delta"; readonly contentIndex: number; readonly delta: string }
  | { readonly type: "toolcall_delta"; readonly contentIndex: number; readonly path: ReadonlyArray<string | number>; readonly delta: string }

export type ToolOutputUpdate =
  | { readonly set: string }
  | { readonly trimStart?: number; readonly append?: string }

/** Streaming chat events carried in `dex.events` (wire-compatible across Web, iOS, and Android). */
export type AgentEvent =
  | SnapshotEvent
  | { readonly type: "run_start" }
  | { readonly type: "run_end" }
  | { readonly type: "message_start"; readonly message: AssistantMessage }
  | { readonly type: "message_update"; readonly changes: ReadonlyArray<MessageChange> }
  | { readonly type: "message_end"; readonly entry: EntryRecord }
  | { readonly type: "entry_appended"; readonly entry: EntryRecord }
  | { readonly type: "tool_execution_start"; readonly toolCallId: string; readonly toolName: string; readonly args?: unknown; readonly parentToolCallId?: string }
  | { readonly type: "tool_execution_update"; readonly toolCallId: string; readonly toolName: string; readonly output?: ToolOutputUpdate; readonly details?: unknown; readonly parentToolCallId?: string }
  | { readonly type: "tool_execution_end"; readonly toolCallId: string; readonly toolName: string; readonly entry?: EntryRecord; readonly parentToolCallId?: string }
  | { readonly type: "inbox_update"; readonly items: ReadonlyArray<unknown> }
  | { readonly type: "auto_retry_start"; readonly at: number; readonly errorMessage: string }
  | { readonly type: "auto_retry_end" }
  | { readonly type: "task_failed"; readonly message: string }

export type ServerMessage =
  /**
   * The chat's entries begin with older ones than the model's context (from before its latest summary or reset; agents
   * from before this send only the context). `earlier`: there are older entries still, which `chatHistory` loads.
   */
  | { readonly type: "dex.snapshot"; readonly sessionId: string; readonly snapshot: SnapshotEvent; readonly earlier?: boolean }
  | { readonly type: "dex.events"; readonly sessionId: string; readonly events: ReadonlyArray<AgentEvent> }
  | { readonly type: "dex.error"; readonly sessionId: string | null; readonly message: string }
  /** Messages waiting their turn in the chat; `held` after you stopped it (nothing goes until you send or pick one). */
  | { readonly type: "dex.queue"; readonly sessionId: string; readonly items: ReadonlyArray<QueuedMessage>; readonly held: boolean }
  /** The chat's stored files, and the VM links being saved into it right now. */
  | { readonly type: "dex.artifacts"; readonly sessionId: string; readonly artifacts: ReadonlyArray<ChatArtifact>; readonly saving: ReadonlyArray<string> }
  | { readonly type: "dex.vm.activity"; readonly sessionId: null; readonly vmKey: string; readonly activity: VmActivity }
  | { readonly type: "dex.vm.output"; readonly sessionId: null; readonly vmKey: string; readonly id: number; readonly data: string }

export const isServerMessage = (value: unknown): value is ServerMessage =>
  typeof value === "object" && value !== null && "type" in value && typeof (value as { type: unknown }).type === "string" && (value as { type: string }).type.startsWith("dex.")
