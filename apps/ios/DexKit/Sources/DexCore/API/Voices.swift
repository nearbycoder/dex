import Foundation

/// Typed RPC methods on `DexClient` for custom cloned voices and cross-sidekick messaging
/// (matching `listVoices`, `getVoice`, `saveVoice`, `deleteVoice`, `messageSidekick` on `DexAgent`).
public extension DexClient {
    func listVoices() async throws -> [CustomVoiceSummary] {
        try await call("listVoices")
    }

    func getVoice(_ id: String) async throws -> CustomVoiceData? {
        try await call("getVoice", .string(id))
    }

    func saveVoice(_ draft: CustomVoiceDraft) async throws -> CustomVoiceSummary {
        try await call("saveVoice", JSONValue(encoding: draft))
    }

    func deleteVoice(_ id: String) async throws {
        try await run("deleteVoice", .string(id))
    }

    /// Sends a message to another sidekick by id, name, or session id, optionally relaying their reply back.
    func messageSidekick(_ target: String, message: String, waitForReply: Bool = false, fromSessionId: String? = nil) async throws -> JSONValue {
        var options: [String: JSONValue] = ["waitForReply": .bool(waitForReply)]
        if let fromSessionId { options["fromSessionId"] = .string(fromSessionId) }
        return try await call("messageSidekick", .string(target), .string(message), .object(options))
    }
}
