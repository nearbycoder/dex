import { ExternalLink } from "lucide-react"
import { useState } from "react"
import { useDex } from "~/client/lib/dex"
import { expiredSince, OAuthConnectPanel, SecretConnect, useOAuthConnectResult } from "./cline-connect"
import { GitHubMark } from "./github-mark"
import { InfoTip } from "./info-tip"

const NEW_TOKEN_URL = "https://github.com/settings/personal-access-tokens/new"

const tokenHelp = (
  <>
    Create a{" "}
    <a className="inline-flex items-center gap-0.5 text-emerald-400 hover:underline" href={NEW_TOKEN_URL} target="_blank" rel="noreferrer">
      fine-grained token <ExternalLink className="size-3" />
    </a>{" "}
    with Contents and Pull requests set to Read and write.{" "}
    <InfoTip label="About the GitHub token">
      New VMs sign the GitHub CLI and git in with it, so projects clone private repos and agents can push and open PRs. Anything on a VM can use
      it, so limit it to the repos Dex needs. Existing VMs pick up a new token after “Re-run setup”.
    </InfoTip>
  </>
)

/**
 * GitHub for chats' VMs. With a GitHub OAuth app configured, one button connects it ("Connect with GitHub");
 * a pasted fine-grained token stays available for access limited to chosen repos.
 */
export function GitHubConnect() {
  const { state, stub } = useDex()
  const github = state?.github
  const result = useOAuthConnectResult("github", "GitHub is connected. New VMs sign in with it.")
  const [useToken, setUseToken] = useState(false)
  const oauth = github?.oauthAvailable ?? false
  const message = result && <p className={`mt-3 text-xs ${result.tone === "error" ? "text-red-400" : "text-emerald-400"}`}>{result.text}</p>

  if (!oauth || useToken || (github?.connected && github.via === "token")) {
    return (
      <div>
        <SecretConnect
          connected={github?.connected ?? false}
          status={`@${github?.login}${github?.via === "token" ? " · token" : ""}${github?.expired ? " · GitHub stopped accepting it: replace it" : ""}`}
          placeholder="github_pat_…"
          help={tokenHelp}
          onConnect={async (token) => {
            const outcome = await stub.connectGitHub(token)
            return outcome.ok ? { ok: true } : outcome
          }}
          onDisconnect={() => stub.disconnectGitHub()}
        />
        {oauth && !github?.connected && (
          <button type="button" onClick={() => setUseToken(false)} className="mt-3 text-xs text-zinc-500 hover:text-zinc-200">
            Connect with GitHub instead
          </button>
        )}
        {message}
      </div>
    )
  }

  return (
    <OAuthConnectPanel
      connected={Boolean(github?.connected)}
      connectHref="/auth/github/connect"
      expired={github?.expired}
      expiredText={`GitHub stopped accepting this connection${expiredSince(github?.expiredAt)} (revoked or expired). New VMs can't sign in and repo search shows public repos only until you reconnect.`}
      expiredReason={github?.expiredReason}
      accountLabel={`@${github?.login}`}
      viaLabel="via GitHub"
      connectedTip={
        github?.renews ? (
          <InfoTip label="About token renewal">
            This GitHub app's tokens expire every eight hours. Dex renews them on its own and signs running VMs in again, so nothing needs a
            reconnect.
          </InfoTip>
        ) : undefined
      }
      onDisconnect={() => void stub.disconnectGitHub()}
      signInIcon={<GitHubMark />}
      signInLabel="Connect with GitHub"
      signInNote={
        <>
          Gives chats' VMs access to your repos (clone, push, pull requests).
          <InfoTip label="About GitHub access">
            GitHub asks you to approve repo and workflow access for Dex. The token is stored encrypted in your agent; new VMs sign the GitHub CLI and
            git in with it. It can reach every repo you can, so for access limited to chosen repos, use a fine-grained token instead. Disconnecting
            revokes it at GitHub.
          </InfoTip>
        </>
      }
      fallbackLabel="Use a fine-grained token instead"
      onUseFallback={() => setUseToken(true)}
      message={message}
    />
  )
}
