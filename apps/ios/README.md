# Dex for iPhone and iPad

The native Dex client, in Swift and SwiftUI with Liquid Glass. It talks to the same agent as the web app, over its WebSocket and HTTP API, and needs no server of its own.

## Layout

```
apps/ios/
  project.yml        the Xcode project, generated with XcodeGen (sources are synced folders)
  Dex.xcodeproj      generated from project.yml and committed, so Xcode opens it as is
  DexKit/            Swift package DexCore: everything that isn't a view (builds and tests on macOS too)
    Sources/DexCore/
      JSON/          JSONValue: free-form JSON through the protocol
      Protocol/      DexState and its records, Pi's transcript entries and agent events, dex.* messages
      Transport/     AgentConnection (the Agents SDK protocol: identity, synced state, RPC, reconnects), WebSocketTransport
      Auth/          the PKCE sign-in client and the Keychain store
      State/         DexClient and ChatFeed, the transcript reducer, ReplyLayout, Inbox, models, the device cache
      OpenUI/        the generative UI engine (OpenUI's lang-core in JavaScriptCore)
      Voice/         voice calls: the text rules, the voice endpoints and model download, Reverb's sampler and the tokenizer, the call controller
      Mock/          MockAgent: an in-process agent speaking the real protocol, for tests and demos (MockVoice for calls)
    Sources/DexVoice/  Reverb-TTS and Whisper on ExecuTorch (the app links it; the extensions don't)
    Tests/           Swift Testing: protocol, reducer, connection, cache, and opt-in live-server tests
  Dex/               the app: App, Navigation, SignIn, Chats, Calls, Machines, Files, Library, Settings, OpenUI, DesignSystem
  DexWidgets/        the WidgetKit extension (dev.trydex.Dex.Widgets): the Sidekick and Sidekicks widgets
  Shared/            compiled into the app and the widgets: the widgets' views, agent colors, the widgets' palette
  DexTests/          app-level unit tests
  DexUITests/        XCUITests for every screen, on the mock agent
  scripts/           test.sh, build-openui-engine.mjs
```

The wire protocol is `apps/web/src/shared/protocol.ts`; the Swift models decode older and newer agents alike (missing fields get the defaults `withStateDefaults` gives them, unknown events and messages are ignored).

Sidekicks' faces are [Open Bot Avatars](https://github.com/DominikScholz/open-bot-avatar), flat, fluffy, or glass (`material`). The ready-made looks and each shape's flat, fluffy, and glass layers (`assets/sidekicks` at the repo root) are bundled as `DexKit/Sources/DexCore/Resources/Sidekicks`; `npm run sidekicks:assets -w @dex/web` rewrites them. The app draws Dex's shapes from those layers (`SidekickArt`: flat bodies tinted, fluffy coats dyed with Open Bot Avatar's dye ramps, or glass bodies tinted from its ray-marched basis, with eyes over them, blinking in a chat's header and on calls) and shows the agent's picture (`image`) for a shape a chat drew. Saving a flat look sends it without a picture (the agent draws one); saving a fluffy or glass look sends its rendered picture so widgets, notifications, and older apps show it too.

## Run it

Xcode 27 (iOS 26 SDK or later). Open `Dex.xcodeproj` and run the Dex scheme, or regenerate the project after changing `project.yml`:

```sh
brew install xcodegen   # once
cd apps/ios && xcodegen
```

At launch, enter your Dex's address (e.g. `dex.example.com`, or `localhost:5173` for `npm run dev`). The **demo** runs on the built-in mock agent: launch with the argument `-DexMock`.

## Signing in

The app signs in through the server's own sign-in page in a system browser sheet (`ASWebAuthenticationSession`), with the PKCE handoff in `apps/web/src/server/native-auth.ts` (the Android app uses the same one):

1. The app makes a verifier and opens `/auth/native/start?challenge=<SHA-256 of it>`.
2. You sign in as usual (GitHub, the owner password, or dev login), then confirm on a "Sign in to the Dex app?" page.
3. The server redirects to `dex://auth/callback?code=…` with a sealed code that expires in 2 minutes; the app trades it, with the verifier, at `POST /auth/native/token` for the ordinary 30-day session token.
4. The token lives in the Keychain (this device only) and goes with every request as the `dex_session` cookie, so every server check (`activeViewer`, Sign out everywhere) applies unchanged. The app renews it with `POST /auth/native/refresh` when less than a week is left.

Signing in to ChatGPT (Settings → Model Subscriptions) goes the other way: OpenAI sends the browser back only to `http://127.0.0.1:1455/auth/callback`, so while its sign-in sheet is open the app listens on that address itself (`Dex/Settings/ChatGPTSignIn.swift`), takes the callback, and hands it to the agent's `finishChatGPTSignIn`. If the port is taken, the page opens in Safari instead and you paste the address it lands on, as on the web; the paste box stays as a fallback either way.

## Tests

```sh
apps/ios/scripts/test.sh                                   # DexCore, then the app's unit and UI tests on iPhone 18 Pro
DEVICE="iPad Pro 13-inch (M5)" apps/ios/scripts/test.sh    # another simulator
ONLY=DexUITests/ChatUITests apps/ios/scripts/test.sh       # one class
cd apps/ios/DexKit && swift test                           # DexCore only (seconds, no simulator)
```

`PerformanceUITests` time launch, opening a long chat, a reply streaming into it while scrolling, and switching chats, on the mock with a 120-exchange chat (`-DexLongChat`); they're opt-in: `TEST_RUNNER_DEX_PERF=1` on the xcodebuild command line.

UI tests run on the mock agent (`-DexMock -DexReset -DexFast`) and save screenshots to `apps/ios/artifacts/` (gitignored). Against a real Dex with dev login (`npm run dev`, `DEV_LOGIN=true`):

- `DEX_LIVE_SERVER=http://localhost:5173 DEX_LIVE_TOKEN=<session token> swift test --filter LiveServerTests` runs DexCore against it (state, RPC, chats, files, refresh, a forged token).
- `TEST_RUNNER_DEX_LIVE_SERVER=http://localhost:5173` on the xcodebuild command line runs `LiveSignInUITests`: the whole sign-in through the browser sheet.

## TestFlight

`scripts/testflight.sh` archives a Release build, signs it for the App Store, and uploads it to App Store Connect, where it shows up in TestFlight once processed. Each upload's build number is the UTC time; bump `MARKETING_VERSION` in `project.yml` for a new version.

Once per deployment:

1. Put your team ID in the gitignored `apps/ios/.deploy.vars`: `DEVELOPMENT_TEAM=ABCDE12345` (`project.yml` leaves it empty so anyone can build their own).
2. In [App Store Connect](https://appstoreconnect.apple.com/apps), add a new iOS app with the bundle ID `dev.trydex.Dex` (the first run of the script registers it if it isn't already, with the widgets' `dev.trydex.Dex.Widgets` and the Push Notifications capability; there's no App Group, which an API key can't register). The name must be unique on the App Store.
3. Either sign in to Xcode (Settings → Accounts) with that team, or create an App Store Connect API key (Users and Access → Integrations, App Manager role) and add `ASC_KEY_ID`, `ASC_ISSUER_ID`, and `ASC_KEY_PATH` to `.deploy.vars`.

Then:

```sh
apps/ios/scripts/testflight.sh            # archive and upload
UPLOAD=0 apps/ios/scripts/testflight.sh   # archive and export build/testflight/Dex.ipa only
```

The app declares that it uses only exempt encryption (`ITSAppUsesNonExemptEncryption`), so builds need no export-compliance answer, and `PrivacyInfo.xcprivacy` lists the required-reason APIs it uses. Internal testers (your team) can install a build as soon as it's processed. External testers need a Beta App Review the first time, and that needs a demo: a Dex address and a sign-in the reviewer can use.

## Devices

iPhone (SE to Pro Max), the foldable iPhone Duo, and iPad. Compact width gets the Liquid Glass tab bar (Chats, Machines, Files, Library, Settings); regular width (iPad, an unfolded foldable, a wide window) gets the sidebar with each Library page and Search, and split views with the list beside the detail. Each window keeps its own place (`Router`), so folding, unfolding, rotating, or resizing keeps the open chat or page. iPad windows each have their own connection, like browser tabs (Open in New Window in a chat's menu, or drag a chat out of the list); keyboard shortcuts are in the menu bar (⌘N, ⌘1–7, ⌘K switch chat, ⌥⌘↑/↓ previous/next chat, ⌘J next chat that's working or has a reply, ⌘E settle, ⌘. stop).

## Many chats at once

- Each chat's message box keeps what you wrote (files too) when you go to another chat, and its text is saved on the device (`Dex/Chats/Drafts.swift`); the chat list shows a Draft line.
- Over a chat on iPhone, a strip of the other chats that are working or have a reply waiting; the switcher (⌘K, the strip's last button, the chat's menu) lists every chat, active ones first.
- New Chat is in every chat's toolbar on iPhone. In a new chat, Send's menu (or ⌥↩) has Send and Start Another: the chat runs in the background and the project, agent, and model stay picked for the next one. Agents and Projects have a Start Chat button on each row.
- A chat's VM files (the web's Files panel: folders, uncommitted changes, diffs) open beside it on iPad and as a sheet on iPhone.

## Notifications

Dex pushes to the app through APNs (`apps/web/src/agent/native-push.ts`, with the deployment's APNs key in Cloudflare secrets), so sidekicks' messages, replies, failures, and the rest arrive with the app closed. The app asks for permission at a moment it makes sense (the first message you send, the first time you open a sidekick, or Settings → Notifications), never at launch; then it registers its token with `registerNativePush("ios", token, environment, "Mona's iPhone · iPhone app")` on every launch (it upserts). The environment comes from the build: `APS_ENVIRONMENT` in `project.yml` sets the `aps-environment` entitlement (development for Debug, production for Release and TestFlight) and the Info.plist's `DexApsEnvironment`, which the app reads back ("sandbox" or "production"). Signing out unsubscribes the device first.

- **Tapping** a notification opens what it's about (its `url`: `/chat/<id>`, `/machine/<key>`, `/notifications`; `PushRoute` maps it to a `dex://` link for `Router.handle`). In the foreground it shows as a banner, except for the chat on screen.
- **Unread**: the agent marks a chat read while presence says it's on screen (the app reports it only while the Chats tab shows the chat, and not visible in the background) and when it opens (`markSessionRead`, a backup). Unread chats and sidekicks are bold with a dot (a sidekick shows what they said); Mark as Unread / Read is in their menus and swipe actions. The app icon's badge is the unread count, from pushes and from the state while the app runs.
- **Settings → Notifications**: this device (permission, push, the kinds including Sidekicks, Only when I'm away, Send a Test), each sidekick's setting (Every message / When they reach out / Off; also on their page, and the bell in their chat toggles every message ↔ off), other devices with their platform, muted chats.
- **Without push** (a deployment without APNs keys, or an older agent: `push.native.ios` is false) the app posts local notifications while it runs or for a short while in the background, with choices kept on the device, as before. With push it posts none of its own, so nothing arrives twice. Mock mode makes up a token and registers it with the mock agent only.
- Scheduled prompts (`[Scheduled task] …` user messages) show as a small "⏰ Scheduled: …" note in every chat, not as a message from you.

## Voice calls

A sidekick's chat (their current conversation) has Call in its header: a full-screen call where you talk and they talk back, as on the web (`apps/web/src/shared/voice.ts`, `client/voice/call.ts`).

- **Hearing you**: the device's speech recognition (`SFSpeechRecognizer`, en-US, on the device when it can be) on an `AVAudioEngine` with voice processing (`.playAndRecord`, `.voiceChat`), so their voice is cancelled out of the microphone. A pause of 1.2 s after your last words (2.2 s when they trail off mid-thought) sends what you said with `sendMessage(sessionId, text, null, { spoken: true })`, and the agent answers briefly, to be heard.
- **Their voice**: Reverb-TTS on the device (`DexKit/Sources/DexVoice`, ExecuTorch from PyTorch's Swift package with its XNNPACK and CoreML backends, pinned in `DexKit/Package.swift`): the model on XNNPACK, the Higgs Audio v2 codec's decoder on CoreML. They download once from `/api/voice/model/<key>?v=<revision>` (`reverb-xnnpack-8da8w.pte`, `reverb-codec-decoder-coreml-fp16.pte`, and the tokenizer) into Application Support/Voice, kept by revision and left out of backups; the voice comes from `/api/voice/preset/<id>.json` or `/api/voice/custom/<id>`. The reply's sentences are spoken as they complete (text with digits, symbols, acronyms, or abbreviations goes to `/api/voice/prepare` first, to be written out as words), and each piece of audio plays right after the last on the same engine.
- **Turn-taking** (`VoiceCall` in DexCore, tested on macOS with MockVoice's ear, voice, and speaker): talking over them (two words that aren't their own voice coming back through the microphone) stops them: the rest of that reply goes unsaid, and its run is aborted. Mute stops listening; leaving the chat or End ends the call.
- **Their voice setting** is on their page (Reverb-TTS's 16 preset voices in 7 languages and your cloned voices, each previewed with their greeting); without one, a voice is picked from their id (`Voice.of`, the web's `voiceOf`).
- **Cloning a voice** (`Dex/Calls/CloneVoiceSheet.swift`): record or import a 3–20 s clip; Whisper (`whisper-base` on CoreML) can transcribe or translate it on the device, and the codec's encoder (`reverb-codec-encoder-xnnpack-int8.pte`) turns it into codes saved with `saveVoice`, so the voice works on the web and Android too. Both models download the first time they're needed.
- The text rules (`VoiceText`) are the web's, checked against its own output in `Fixtures/Voice/voice-parity.json` (made by running `shared/voice.ts` in Node). `ReverbSmokeTests` (opt-in) runs the real models end to end, speaking, Whisper, and cloning: set `DEX_VOICE_SMOKE_DIR` to a folder with the downloaded `.pte` files, the tokenizers, and `en_female_narrator.json`, and run `swift test -Xlinker -all_load --filter ReverbSmokeTests` in `DexKit`.
- In mock mode (`-DexMock`) a call hears a scripted line (`-DexCallSays "Hi there|And another"`, one line each time it starts listening) and plays silently; no microphone or server.

## Widgets

`DexWidgets` (bundle id `dev.trydex.Dex.Widgets`) has two widgets:

- **Sidekick** (small, medium, and the Lock Screen's circular and rectangular): pick one of your sidekicks (an App Intent whose entities come from the widgets' kept snapshot, fetched when there's none yet). Their round picture on their color, name, an unread dot, and their latest words (medium) or tagline; tapping opens their chat, and the medium one's Message button opens it with the caret in the box (`dex://chat/<id>?compose=1`).
- **Sidekicks** (medium, large): up to 4 or 8 sidekicks in a grid with unread dots and the total unread count, each opening their chat.

They fetch `GET /api/sidekicks` themselves (with `?images=0` while the pictures they keep are recent, cover everyone, and match the app's digest of them) with the app's session. There's no App Group (signing with an App Store Connect API key can't register one): the app shares one small Keychain item (`WidgetShare`: the session, the theme's accent, a digest of the sidekicks' pictures) in the access group `<team>.dev.trydex.Dex.shared`, which both targets list in `keychain-access-groups` (team-prefixed groups need no registration; the code reads the prefix from Info.plist's `DexAppIdentifierPrefix`, and without one, as in an unsigned simulator build, the widgets show they're signed out). The app's own sign-in stays in its own group. The extension keeps the snapshot and pictures (files) in its own Application Support folder for when Dex can't be reached. They refresh about every 15 minutes; while the app runs it reloads them when sidekicks or chats change (debounced), when a push arrives, when you sign in, and when the theme changes. Signing out removes the session from the shared item, and the widgets then forget what they kept. `DexTests/WidgetSnapshotTests` draws every widget, light and dark, into `artifacts/widgets/` (WidgetKit's previews can't be captured).
