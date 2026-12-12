import DexCore
import SwiftUI

/// A call in progress, over the whole screen (the web's VoiceCallPanel): reactive orb/face (moves with their voice
/// and your mic input), live tool activity, hands-free or hold-to-talk, instant Send Now / Interrupt, and Mute / End.
struct CallView: View {
    let call: VoiceCall
    let target: CallTarget
    let feed: ChatFeed
    let close: () -> Void

    @State private var actionFeedback = 0

    private var activeToolActivity: String? {
        guard let active = feed.transcript.tools.values.first(where: { $0.status == "running" || $0.status == "pending" }) else {
            return nil
        }
        return "\(ReplyLayout.activity(active.name))…"
    }

    private var statusLine: String {
        if call.phase == .thinking, let tool = activeToolActivity, call.downloading == nil, !call.muted {
            return tool
        }
        return call.status
    }

    private var canSendNow: Bool {
        !call.isOver && !call.pushToTalk && !call.muted && call.phase == .listening
            && !call.heard.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var canInterrupt: Bool {
        !call.isOver && (call.phase == .speaking || (call.phase == .thinking && activeToolActivity != nil))
    }

    var body: some View {
        let tint = AgentColors.color(target.color)
        VStack(spacing: 0) {
            topBar
                .padding(.horizontal, 20)
                .padding(.top, 12)
            Spacer(minLength: 16)
            VStack(spacing: 22) {
                face
                VStack(spacing: 6) {
                    Text(target.name)
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(.white)
                    HStack(spacing: 6) {
                        if call.phase == .thinking {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white.opacity(0.7))
                        }
                        Text(statusLine)
                            .font(.subheadline)
                            .foregroundStyle(statusColor)
                            .contentTransition(.opacity)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("call.status")
                words
                    .frame(maxWidth: 440, minHeight: 110, alignment: .top)
                quickActions
                    .frame(minHeight: 38)
            }
            .padding(.horizontal, 28)
            Spacer(minLength: 16)
            controls
                .padding(.bottom, 28)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            ZStack {
                Color(white: 0.06)
                RadialGradient(colors: [tint.opacity(0.35), .clear], center: .init(x: 0.5, y: 0.32), startRadius: 10, endRadius: 420)
            }
            .ignoresSafeArea()
        }
        .environment(\.colorScheme, .dark)
        .animation(.smooth(duration: 0.22), value: call.saying)
        .animation(.smooth(duration: 0.22), value: call.heard)
        .animation(.smooth(duration: 0.2), value: call.pushToTalk)
        .animation(.smooth(duration: 0.16), value: call.holding)
        // The reply after your latest words, as it streams.
        .onChange(of: CallReply.latest(feed.displayItems, running: feed.transcript.running), initial: true) { _, reply in
            call.reply(reply)
        }
        // Leaving (the chat closes, the app's window goes) ends it.
        .onDisappear { call.end() }
        .sensoryFeedback(.impact(weight: .light), trigger: call.phase == .speaking)
        .sensoryFeedback(.impact(weight: .medium), trigger: actionFeedback)
    }

    private var statusColor: Color {
        if call.holding { return .red }
        if call.phase == .listening && !call.muted && call.downloading == nil { return .green }
        if call.phase == .speaking { return .green.opacity(0.9) }
        return .white.opacity(0.65)
    }

    private var topBar: some View {
        HStack {
            HStack(spacing: 6) {
                Image(systemName: "waveform")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.green)
                Text(target.voiceLabel)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white.opacity(0.75))
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(.white.opacity(0.08), in: Capsule())

            Spacer()

            if !call.isOver {
                Button {
                    call.setPushToTalk(!call.pushToTalk)
                    actionFeedback += 1
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: call.pushToTalk ? "hand.tap.fill" : "waveform.and.mic")
                            .font(.caption.weight(.semibold))
                        Text(call.pushToTalk ? "Hold to talk" : "Hands-free")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(call.pushToTalk ? .green : .white.opacity(0.8))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(call.pushToTalk ? Color.green.opacity(0.18) : .white.opacity(0.08), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("call.pttToggle")
            }
        }
    }

    /// Their face: grows with their voice when speaking, and glows with your live microphone ring when you speak.
    private var face: some View {
        // Pause level polling when idle/thinking/muted, and cap meter refresh to 30 fps (matching linear 80ms smoothing).
        let animatingLevels = !call.isOver && (call.phase == .speaking || (call.phase == .listening && !call.muted && (!call.pushToTalk || call.holding)))
        return TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !animatingLevels)) { _ in
            let speakLevel = call.phase == .speaking ? call.level : 0
            let micLevel = (!call.muted && call.phase != .speaking && (!call.pushToTalk || call.holding)) ? call.micLevel : 0
            let ringLevel = call.phase == .speaking ? speakLevel : micLevel
            let ringColor: Color = call.holding ? .red : .green

            ZStack {
                if ringLevel > 0.02 || call.holding || (call.phase == .listening && !call.muted && !call.pushToTalk) {
                    Circle()
                        .strokeBorder(ringColor.opacity(min(0.85, 0.16 + ringLevel * 0.7)), lineWidth: 2.5)
                        .background(Circle().fill(ringColor.opacity(min(0.22, ringLevel * 0.25))))
                        .frame(width: 192, height: 192)
                        .scaleEffect(1 + ringLevel * 0.16)
                        .animation(.linear(duration: 0.08), value: ringLevel)
                }

                avatarView
                    .scaleEffect(1 + speakLevel * 0.12 + micLevel * 0.03)
                    .shadow(color: AgentColors.color(target.color).opacity(0.25 + speakLevel * 0.5), radius: 24 + speakLevel * 30)
                    .animation(.linear(duration: 0.08), value: speakLevel)
            }
            .contentShape(Circle())
            .onTapGesture {
                if call.phase == .speaking {
                    call.interrupt()
                    actionFeedback += 1
                } else if canSendNow {
                    call.sendNow()
                    actionFeedback += 1
                }
            }
        }
        .overlay {
            if call.phase == .thinking || call.phase == .starting {
                Circle()
                    .strokeBorder(.white.opacity(0.35), lineWidth: 2)
                    .frame(width: 190, height: 190)
                    .phaseAnimator([0.94, 1.06]) { ring, scale in ring.scaleEffect(scale).opacity(2.1 - scale * 1.5) } animation: { _ in .easeInOut(duration: 0.9) }
            }
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var avatarView: some View {
        switch target.kind {
        case .character(let character):
            CharacterAvatar(character, size: 164, live: true)
        case .agent(let agent):
            AgentAvatar(icon: agent.icon, color: agent.color, size: 144)
        case .chat:
            ZStack {
                Circle()
                    .fill(AgentColors.color(target.color).opacity(0.24))
                    .frame(width: 144, height: 144)
                Image(systemName: "waveform")
                    .font(.system(size: 54, weight: .semibold))
                    .foregroundStyle(.white)
            }
        }
    }

    @ViewBuilder
    private var words: some View {
        VStack(spacing: 12) {
            if !call.saying.isEmpty {
                Text(call.saying)
                    .font(.title3.weight(.medium))
                    .foregroundStyle(.white)
                    .accessibilityIdentifier("call.saying")
            } else if !call.heard.isEmpty {
                Text("“\(call.heard)”")
                    .font(.body)
                    .foregroundStyle(.white.opacity(0.75))
                    .accessibilityIdentifier("call.heard")
            } else if !call.turns.isEmpty {
                VStack(spacing: 6) {
                    ForEach(call.turns.suffix(2)) { turn in
                        Text(turn.role == .user ? "You: \(turn.text)" : turn.text)
                            .font(.footnote)
                            .foregroundStyle(turn.role == .user ? .white.opacity(0.45) : .white.opacity(0.65))
                            .lineLimit(2)
                    }
                }
            }
            if let error = call.error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("call.error")
            }
        }
        .multilineTextAlignment(.center)
        .lineLimit(6)
    }

    @ViewBuilder
    private var quickActions: some View {
        HStack(spacing: 12) {
            if canSendNow {
                Button {
                    call.sendNow()
                    actionFeedback += 1
                } label: {
                    Label("Send now", systemImage: "paperplane.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(Color.green, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("call.sendNow")
            }
            if canInterrupt {
                Button {
                    call.interrupt()
                    actionFeedback += 1
                } label: {
                    Label("Interrupt", systemImage: "stop.fill")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.white.opacity(0.9))
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(.white.opacity(0.14), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("call.interrupt")
            }
        }
    }

    private var controls: some View {
        HStack(spacing: 32) {
            if !call.isOver {
                if call.pushToTalk {
                    holdToTalkButton
                } else {
                    Button {
                        call.setMuted(!call.muted)
                    } label: {
                        Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill")
                            .font(.title2)
                            .frame(width: 68, height: 68)
                            .foregroundStyle(call.muted ? .black : .white)
                            .background(call.muted ? Color.white : Color.white.opacity(0.16), in: .circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(call.muted ? "Unmute" : "Mute")
                    .accessibilityAddTraits(call.muted ? .isSelected : [])
                    .accessibilityIdentifier("call.mute")
                    .sensoryFeedback(.selection, trigger: call.muted)
                }
            }
            Button {
                call.end()
                close()
            } label: {
                Image(systemName: "phone.down.fill")
                    .font(.title2)
                    .frame(width: 68, height: 68)
                    .foregroundStyle(.white)
                    .background(Color.red, in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(call.isOver ? "Close" : "End Call")
            .accessibilityIdentifier("call.end")
        }
    }

    private var holdToTalkButton: some View {
        HStack(spacing: 10) {
            Image(systemName: "mic.fill")
                .font(.title3.weight(.semibold))
            Text(call.holding ? "Release to send" : "Hold to talk")
                .font(.headline)
        }
        .foregroundStyle(.white)
        .frame(height: 68)
        .padding(.horizontal, 26)
        .background(call.holding ? Color.red : Color.green, in: Capsule())
        .scaleEffect(call.holding ? 1.05 : 1.0)
        .shadow(color: (call.holding ? Color.red : Color.green).opacity(0.35), radius: call.holding ? 18 : 8)
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    if !call.holding {
                        call.beginHold()
                        actionFeedback += 1
                    }
                }
                .onEnded { _ in
                    if call.holding {
                        call.endHold()
                        actionFeedback += 1
                    }
                }
        )
        .accessibilityLabel(call.holding ? "Release to send" : "Hold to talk")
        .accessibilityIdentifier("call.holdToTalk")
    }
}

/// Call: a sidekick's chat (their current conversation) has it in its header.
struct CallButton: View {
    @Environment(DexClient.self) private var client
    let character: CharacterProfile
    let start: () -> Void

    var body: some View {
        Button(action: start) {
            Label("Call", systemImage: "phone")
        }
        .disabled(!client.isConnected)
        .accessibilityLabel("Call \(character.name)")
        .accessibilityHint("A voice call: talk, and they talk back")
        .accessibilityIdentifier("chat.call")
    }
}
