import { ExternalLink, Monitor } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { useDex } from "~/client/lib/dex"
import { expiredSince, OAuthConnectPanel, SecretConnect, useOAuthConnectResult } from "./cline-connect"
import { InfoTip } from "./info-tip"

const link = "inline-flex items-center gap-0.5 text-emerald-400 hover:underline"

const apiKeyHelp = (
  <>
    Create an API key in your{" "}
    <a className={link} href="https://boat.dev" target="_blank" rel="noreferrer">
      boat.dev <ExternalLink className="size-3" />
    </a>{" "}
    account.{" "}
    <InfoTip label="About boat.dev keys">
      Chats' VMs run on this account, so boat.dev bills it for the time they run (they stop after a few idle minutes). Dex checks the key, then
      stores it encrypted in your agent; it's never sent to the browser. To switch accounts, delete your VMs first: they live in the account that
      made them.
    </InfoTip>
  </>
)

/**
 * boat.dev: the account chats' VMs run (and bill) on. With a boat.dev OAuth app configured (`BOAT_CLIENT_ID`),
 * one button connects it ("Sign in with boat.dev"); pasting an API key stays available too.
 */
export function BoatConnect() {
  const { state, stub } = useDex()
  const boat = state?.boat
  const result = useOAuthConnectResult("boat", "boat.dev is connected. New VMs run on your boat.dev account.", true)
  const [useKey, setUseKey] = useState(false)
  const [disconnectError, setDisconnectError] = useState<string | null>(null)
  const oauth = boat?.oauthAvailable ?? false

  const message =
    (disconnectError && <p className="mt-3 text-xs text-red-400">{disconnectError}</p>) ||
    (result && <p className={`mt-3 text-xs ${result.tone === "error" ? "text-red-400" : "text-emerald-400"}`}>{result.text}</p>)

  const disconnect = async () => {
    setDisconnectError(null)
    const outcome = await stub.disconnectBoat()
    if (!outcome.ok) {
      setDisconnectError(outcome.error)
      toast.error(outcome.error)
    } else {
      toast.success("Disconnected boat.dev")
    }
    return outcome
  }

  if (!oauth || useKey || (boat?.connected && (boat.source === "server" || boat.via !== "oauth"))) {
    return (
      <div>
        <SecretConnect
          connected={boat?.connected ?? false}
          status={boat?.source === "user" ? <span className="font-mono">{boat.keyHint}</span> : "This deployment's account"}
          placeholder={boat?.source === "user" ? "New boat.dev API key" : "boat.dev API key"}
          help={apiKeyHelp}
          onConnect={async (key) => {
            const outcome = await stub.connectBoat(key)
            return outcome.ok ? { ok: true } : outcome
          }}
          onDisconnect={boat?.source === "user" ? disconnect : undefined}
        />
        {oauth && (!boat?.connected || boat.source === "server") && (
          <div className="mt-3">
            {useKey ? (
              <button type="button" onClick={() => setUseKey(false)} className="text-xs text-zinc-500 hover:text-zinc-200">
                Sign in with boat.dev instead
              </button>
            ) : (
              <a href="/auth/boat/connect" className="text-xs text-emerald-400 hover:underline">
                Sign in with your own boat.dev account instead
              </a>
            )}
          </div>
        )}
        {message}
      </div>
    )
  }

  return (
    <OAuthConnectPanel
      connected={Boolean(boat?.connected)}
      connectHref="/auth/boat/connect"
      expired={boat?.expired}
      expiredText={`boat.dev stopped accepting this connection${expiredSince(boat?.expiredAt)} (revoked or expired). Reconnect to resume starting and controlling VMs.`}
      expiredReason={boat?.expiredReason}
      accountLabel={boat?.account ?? boat?.keyHint ?? "boat.dev account"}
      viaLabel="via boat.dev"
      connectedTip={
        <InfoTip label="About boat.dev sign-in">
          Tokens rotate automatically every hour inside your agent, so nothing needs reconnecting. Disconnecting revokes Dex's refresh token at
          boat.dev.
        </InfoTip>
      }
      onDisconnect={() => void disconnect()}
      signInIcon={<Monitor className="size-4" />}
      signInLabel="Sign in with boat.dev"
      signInNote={
        <>
          Connect your boat.dev account with one click—no API key to copy.
          <InfoTip label="About Sign in with boat.dev">
            boat.dev asks you to approve sandbox, exec, file, port, desktop, and snapshot access for Dex. Tokens are stored encrypted in your agent
            and rotate automatically. Disconnecting revokes Dex's access at boat.dev.
          </InfoTip>
        </>
      }
      fallbackLabel="Use an API key instead"
      onUseFallback={() => setUseKey(true)}
      message={message}
    />
  )
}
