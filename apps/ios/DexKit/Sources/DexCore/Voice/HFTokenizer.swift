import Foundation

/// Pure-Swift HuggingFace `tokenizer.json` BPE tokenizer supporting both Reverb-TTS (Qwen2 BPE, pair-array merges)
/// and Whisper (GPT-2 byte-level BPE, string merges). Thread-safe and `Sendable` once loaded.
public final class HFTokenizer: Sendable {
    private struct Pair: Hashable, Sendable {
        let first: String
        let second: String
    }

    /// Trie node for O(N) longest-match scanning of added/special tokens (handles Whisper's 1,600+ tokens cleanly).
    private final class TrieNode: @unchecked Sendable {
        var children: [Character: TrieNode] = [:]
        var tokenId: Int32?
    }

    public let vocabSize: Int
    private let normalizeNFC: Bool
    private let addPrefixSpace: Bool
    private let vocab: [String: Int32]
    private let idToToken: [Int32: String]
    private let specialIds: Set<Int32>
    private let addedTokens: [String: Int32]
    private let addedTrie: TrieNode
    private let merges: [Pair: Int]
    private let splitRegex: NSRegularExpression?
    /// Bounded BPE piece cache so recurring words encode in O(1) across voice turns.
    private final class PieceCache: @unchecked Sendable {
        private let lock = NSLock()
        private var entries: [String: [Int32]] = [:]
        func get(_ key: String) -> [Int32]? { lock.withLock { entries[key] } }
        func set(_ key: String, _ ids: [Int32]) {
            lock.withLock {
                if entries.count >= 2_048 { entries.removeAll(keepingCapacity: true) }
                entries[key] = ids
            }
        }
    }
    private let bpeCache = PieceCache()

    private static let byteToUnicodeStr: [String] = (0..<256).map { String(byteToUnicode[UInt8($0)]!) }

    private static let gpt2Pattern = #"'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+"#
    private static let qwen2Pattern = #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#

    /// Standard GPT-2 byte <-> unicode character tables (256 entries).
    private static let byteToUnicode: [UInt8: Character] = {
        var bs: [Int] = Array(33...126) + Array(161...172) + Array(174...255)
        var cs = bs
        var n = 0
        for b in 0..<256 where !bs.contains(b) {
            bs.append(b)
            cs.append(256 + n)
            n += 1
        }
        var map: [UInt8: Character] = [:]
        for (b, c) in zip(bs, cs) {
            map[UInt8(b)] = Character(UnicodeScalar(c)!)
        }
        return map
    }()

    private static let unicodeToByte: [Character: UInt8] = {
        var map: [Character: UInt8] = [:]
        for (b, ch) in byteToUnicode { map[ch] = b }
        return map
    }()

    public convenience init(contentsOf url: URL) throws {
        try self.init(data: try Data(contentsOf: url))
    }

    public init(data: Data) throws {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let model = root["model"] as? [String: Any],
              let rawVocab = model["vocab"] as? [String: Any] else {
            throw VoiceError("Invalid tokenizer.json format.")
        }

        // Normalizer
        if let normalizer = root["normalizer"] as? [String: Any],
           let type = normalizer["type"] as? String, type == "NFC" {
            self.normalizeNFC = true
        } else {
            self.normalizeNFC = false
        }

        // Pre-tokenizer regex and add_prefix_space
        var regexPattern: String?
        var prefixSpace = false
        if let pre = root["pre_tokenizer"] as? [String: Any] {
            let type = pre["type"] as? String
            if type == "ByteLevel" {
                prefixSpace = (pre["add_prefix_space"] as? Bool) ?? false
                if (pre["use_regex"] as? Bool) ?? true {
                    regexPattern = Self.gpt2Pattern
                }
            } else if type == "Sequence", let list = pre["pretokenizers"] as? [[String: Any]] {
                for item in list {
                    let subType = item["type"] as? String
                    if subType == "Split",
                       let patternObj = item["pattern"] as? [String: Any],
                       let pattern = patternObj["Regex"] as? String {
                        regexPattern = pattern
                    } else if subType == "ByteLevel" {
                        prefixSpace = (item["add_prefix_space"] as? Bool) ?? false
                        if regexPattern == nil, (item["use_regex"] as? Bool) ?? false {
                            regexPattern = Self.gpt2Pattern
                        }
                    }
                }
            }
        }
        self.addPrefixSpace = prefixSpace
        if let regexPattern {
            self.splitRegex = (try? NSRegularExpression(pattern: regexPattern)) ?? (try? NSRegularExpression(pattern: Self.qwen2Pattern))
        } else {
            self.splitRegex = nil
        }

        // Base vocabulary
        var vocabMap: [String: Int32] = Dictionary(minimumCapacity: rawVocab.count + 2048)
        var reverseMap: [Int32: String] = Dictionary(minimumCapacity: rawVocab.count + 2048)
        var maxId: Int32 = -1
        for (token, rawId) in rawVocab {
            guard let num = rawId as? NSNumber else { continue }
            let id = num.int32Value
            vocabMap[token] = id
            reverseMap[id] = token
            if id > maxId { maxId = id }
        }

        // Added & special tokens
        var specials: Set<Int32> = []
        var addedMap: [String: Int32] = [:]
        let trie = TrieNode()
        if let rawAdded = root["added_tokens"] as? [[String: Any]] {
            for entry in rawAdded {
                guard let content = entry["content"] as? String, !content.isEmpty,
                      let num = entry["id"] as? NSNumber else { continue }
                let id = num.int32Value
                let isSpecial = (entry["special"] as? Bool) ?? false
                vocabMap[content] = id
                reverseMap[id] = content
                addedMap[content] = id
                if isSpecial { specials.insert(id) }
                if id > maxId { maxId = id }

                var node = trie
                for ch in content {
                    if let next = node.children[ch] {
                        node = next
                    } else {
                        let next = TrieNode()
                        node.children[ch] = next
                        node = next
                    }
                }
                node.tokenId = id
            }
        }
        self.vocab = vocabMap
        self.idToToken = reverseMap
        self.specialIds = specials
        self.addedTokens = addedMap
        self.addedTrie = trie
        self.vocabSize = Int(maxId) + 1

        // BPE merges: supports both ["a", "b"] arrays (Reverb) and "a b" strings (Whisper)
        var mergeMap: [Pair: Int] = [:]
        if let rawMerges = model["merges"] as? [Any] {
            mergeMap.reserveCapacity(rawMerges.count)
            for (rank, entry) in rawMerges.enumerated() {
                if let pair = entry as? [String], pair.count == 2 {
                    mergeMap[Pair(first: pair[0], second: pair[1])] = rank
                } else if let line = entry as? String, let spaceIdx = line.firstIndex(of: " ") {
                    let first = String(line[..<spaceIdx])
                    let second = String(line[line.index(after: spaceIdx)...])
                    mergeMap[Pair(first: first, second: second)] = rank
                }
            }
        }
        self.merges = mergeMap
    }

    public func tokenToId(_ token: String) -> Int32? {
        vocab[token]
    }

    public func idToTokenString(_ id: Int32) -> String? {
        idToToken[id]
    }

    /// Encodes `text` into BPE token IDs, matching added/special tokens verbatim before pre-tokenization.
    public func encode(_ text: String) -> [Int32] {
        guard !text.isEmpty else { return [] }
        let chars = Array(text)
        var ids: [Int32] = []
        var chunkStart = 0
        var i = 0

        while i < chars.count {
            if let (matchedLen, tokenId) = matchAddedToken(chars, at: i) {
                if i > chunkStart {
                    let segment = String(chars[chunkStart..<i])
                    encodePlainSegment(segment, into: &ids)
                }
                ids.append(tokenId)
                i += matchedLen
                chunkStart = i
            } else {
                i += 1
            }
        }
        if chunkStart < chars.count {
            encodePlainSegment(String(chars[chunkStart..<chars.count]), into: &ids)
        }
        return ids
    }

    /// Decodes token IDs back into a UTF-8 string (byte-level BPE).
    public func decode(_ ids: [Int32], skipSpecialTokens: Bool = true) -> String {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(ids.count * 4)
        for id in ids {
            if skipSpecialTokens && specialIds.contains(id) { continue }
            guard let token = idToToken[id] else { continue }
            if addedTokens[token] != nil {
                bytes.append(contentsOf: token.utf8)
                continue
            }
            for ch in token {
                if let byte = Self.unicodeToByte[ch] {
                    bytes.append(byte)
                } else {
                    bytes.append(contentsOf: String(ch).utf8)
                }
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private func matchAddedToken(_ chars: [Character], at start: Int) -> (Int, Int32)? {
        var node = addedTrie
        var best: (Int, Int32)?
        var idx = start
        while idx < chars.count, let next = node.children[chars[idx]] {
            node = next
            idx += 1
            if let id = node.tokenId {
                best = (idx - start, id)
            }
        }
        return best
    }

    private func encodePlainSegment(_ raw: String, into ids: inout [Int32]) {
        var text = normalizeNFC ? raw.precomposedStringWithCanonicalMapping : raw
        if addPrefixSpace && !text.hasPrefix(" ") {
            text = " " + text
        }
        let pieces: [String]
        if let regex = splitRegex {
            let ns = text as NSString
            let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
            pieces = matches.map { ns.substring(with: $0.range) }
        } else {
            pieces = [text]
        }

        for piece in pieces where !piece.isEmpty {
            if let cached = bpeCache.get(piece) {
                ids.append(contentsOf: cached)
                continue
            }
            let encodedWord = piece.utf8.map { Self.byteToUnicodeStr[Int($0)] }
            let merged = applyBPE(encodedWord)
            var pieceIds: [Int32] = []
            pieceIds.reserveCapacity(merged.count)
            for token in merged {
                if let id = vocab[token] {
                    pieceIds.append(id)
                }
            }
            bpeCache.set(piece, pieceIds)
            ids.append(contentsOf: pieceIds)
        }
    }

    private func applyBPE(_ symbols: [String]) -> [String] {
        var word = symbols
        guard word.count > 1 else { return word }

        while word.count > 1 {
            var bestRank = Int.max
            var bestPair: Pair?
            for i in 0..<(word.count - 1) {
                let pair = Pair(first: word[i], second: word[i + 1])
                if let rank = merges[pair], rank < bestRank {
                    bestRank = rank
                    bestPair = pair
                }
            }
            guard let pair = bestPair else { break }
            var next: [String] = []
            next.reserveCapacity(word.count)
            var i = 0
            while i < word.count {
                if i + 1 < word.count && word[i] == pair.first && word[i + 1] == pair.second {
                    next.append(pair.first + pair.second)
                    i += 2
                } else {
                    next.append(word[i])
                    i += 1
                }
            }
            word = next
        }
        return word
    }
}
