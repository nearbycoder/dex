import Foundation
import Testing
@testable import DexCore

/// Replies read aloud as they stream in (apps/web/tests/voice-stream.test.ts): what was read stays read, each word is
/// read once, and a reply cut anywhere reads as the whole.
@Suite struct VoiceStreamTests {
    /// What a phrase stream says of `reply` as it arrives a UTF-16 unit at a time, then once it's over.
    static func phrases(_ reply: String) -> [String] {
        var stream = VoicePhraseStream()
        let units = Array(reply.utf16)
        var said: [String] = []
        for end in units.indices { said += stream.take(String(decoding: units[...end], as: UTF16.self)) }
        return said + stream.rest(reply)
    }

    @Test func theReviewedRepliesAreReadWholeEachWordOnce() {
        #expect(Self.phrases("Call `get_user` first. Then call `set_user` with the result. Done.") == [
            "Call get_user first.", "Then call set_user with the result.", "Done."
        ])
        // Emphasis doesn't span a sentence end, so its marks stay rather than swallow the sentence after it.
        #expect(Self.phrases("*Note. This* matters a lot.") == ["*Note.", "This* matters a lot."])
        #expect(Self.phrases("Use a < b here. And then c > d holds.") == ["Use a < b here.", "And then c > d holds."])
    }

    @Test func namesKeepTheirUnderscoresAndAComparisonIsNotATag() {
        #expect(VoiceText.speakable("Call get_user and set_user, or snake_case_word.") == "Call get_user and set_user, or snake_case_word.")
        #expect(VoiceText.speakable("If a < b and c > d, swap them.") == "If a < b and c > d, swap them.")
        #expect(VoiceText.speakable("Some _emphasis_ and <b>bold</b> text.") == "Some emphasis and bold text.")
        #expect(VoiceText.speakable("- **Bold.**\n1. Run `ls.`") == "Bold.\nRun ls.")
    }

    @Test func aSentenceEndsAfterNoOrASmallLetterAndTheNextStartsWithACapitalInAnyScript() {
        #expect(VoiceText.sentences("Is it raining? No. It is sunny.") == ["Is it raining?", "No.", "It is sunny."])
        #expect(VoiceText.sentences("No. 5 is next.") == ["No. 5 is next."])
        #expect(VoiceText.sentences("Pick option b. Then go.") == ["Pick option b.", "Then go."])
        #expect(VoiceText.sentences("Il est là. Élise arrive. Ça va.") == ["Il est là.", "Élise arrive.", "Ça va."])
        #expect(VoiceText.sentences("¿Qué tal? ¡Muy bien! Gracias.") == ["¿Qué tal?", "¡Muy bien!", "Gracias."])
        #expect(VoiceText.sentences("He said “hi.” Then left.") == ["He said “hi.”", "Then left."])
    }

    @Test func aSentenceThatEndsInANumberIsReadAsSoonAsASpaceFollowsIt() {
        var phrases = VoicePhraseStream()
        #expect(phrases.take("It costs 42. ") == ["It costs 42."])
        #expect(phrases.take("It costs 42. Then").isEmpty)
        var sentences = SentenceStream()
        #expect(sentences.take("It costs 42. T") == ["It costs 42."])
        #expect(sentences.rest("It costs 42. Then more.") == ["Then more."])
    }

    @Test func aReplyThatIsRewrittenRatherThanContinuedIsNotReadAgain() {
        var stream = VoicePhraseStream()
        #expect(stream.take("Call get_user first. Then") == ["Call get_user first."])
        #expect(stream.take("Call getuser first. Then more. Done") == ["Then more."])
        #expect(stream.rest("Call getuser first. Then more. Done.") == ["Done."])
    }

    @Test func aTitleALatinAbbreviationOrAnInitialInsideInlineMarkdownIsReadWithoutTheMarks() {
        #expect(VoiceText.speakable("See **Dr. Smith** today.") == "See Dr. Smith today.")
        #expect(VoiceText.speakable("Read [Dr. Smith’s page](https://x.y/z) now.") == "Read Dr. Smith’s page now.")
        #expect(VoiceText.speakable("Try **e.g. this**, [i.e. that](u), *J. R. R. Tolkien*, `vs. x`, and ~~U.S. law~~.")
            == "Try e.g. this, i.e. that, J. R. R. Tolkien, vs. x, and U.S. law.")
        #expect(VoiceText.speakable("*“Dr. Who” by Prof. X* and _see Dr. Smith_.") == "“Dr. Who” by Prof. X and see Dr. Smith.")
        // After a character outside the BMP that can't join the word, too.
        #expect(VoiceText.speakable("😀*Dr. Smith* and **𝐀. Smith** go.") == "😀Dr. Smith and 𝐀. Smith go.")
        #expect(Self.phrases("See **Dr. Smith** today. Then more.") == ["See Dr. Smith today.", "Then more."])
        #expect(Self.phrases("Read [Dr. Smith’s page](https://x.y/z) now.") == ["Read Dr. Smith’s page now."])
        #expect(VoiceText.sentences(VoiceText.speakable("See **Dr. Smith** today. Then more.")) == ["See Dr. Smith today.", "Then more."])
    }

    @Test func aStopThatMoreOfAReplyMayStillMakeASentencesEndKeepsBoundingInlineMarkdown() {
        // "No." depends on what follows, a closer after a stop ends a sentence anyway, and a word joined to the one
        // before (by a letter, or a `_` that stays) is no abbreviation.
        // A letter or digit outside the BMP joins it too.
        for text in ["**No. 5** wins.", "*(see Dr.) Then* more.", "x*Dr. Smith* and __e.g. this__.", "x𝐀*Dr. Smith* and 𝟎**Dr. Who** go."] {
            #expect(VoiceText.speakable(text) == text)
        }
    }

    @Test func aLongSentenceIsNotCutAtAPauseWhileItsMarksMayStillChangePastAnAbbreviationToo() {
        let long = "Call the thing then the other thing and then the next thing and also the last thing for "
        #expect(Self.phrases("**See Dr. Smith, \(long)now, and more.** Done.") == ["See Dr. Smith, \(long)now,", "and more.", "Done."])
        #expect(VoiceText.lastSentenceHasMarks("**See Dr. Smith, \(long)now, and"))
        #expect(VoiceText.lastSentenceHasMarks("*`Dr`. Smith, \(long)now, and"))
        #expect(VoiceText.lastSentenceHasMarks("*[Dr](u). Smith, \(long)now, and"))
        #expect(!VoiceText.lastSentenceHasMarks("**No. Smith, \(long)now, and"))
        #expect(!VoiceText.lastSentenceHasMarks("*(see Dr.) Smith, \(long)now, and"))
    }

    @Test func lineEndsAreJavaScripts() {
        // `\r`, U+2028 and U+2029 end a line (a heading after them is one); `\f`, `\v` and U+0085 don't, as on the web.
        #expect(VoiceText.speakable("Line one\r\n# Heading\r\n- item\r\nEnd.") == "Line one\r\nHeading.\r\nitem.\r\nEnd.")
        #expect(VoiceText.speakable("Para\u{2028}# Heading") == "Para\u{2028}Heading.")
        #expect(VoiceText.speakable("Text\u{000C}# Not a heading\u{0085}- nor an item") == "Text\u{000C}# Not a heading\u{0085}- nor an item")
    }

    // MARK: Random replies, as the web's property tests make them

    /// Replies from the web property's vocabulary: sentences in several scripts, snake_case names, numbers,
    /// abbreviations (also inside inline marks), inline marks that open and close (or don't), tags, links and images
    /// with a mark inside, line structure, an address, and long run-on stretches that reach a clause pause. Line ends
    /// JavaScript and ICU read differently are in here too.
    static let vocabulary: [(weight: Int, tokens: [String])] = [
        (6, ["Call", "then", "the", "Note", "This", "it", "matters", "a", "b", "lot", "Élise", "ça", "Qué", "x", "Done"]),
        (2, ["get_user", "set_user", "_id", "__init__", "a_b_c", "snake_case"]),
        (1, ["42.", "3.14", "7", "1."]),
        (4, [".", "?", "!", "…", ",", ":", ";", ".\"", ".)", "?!", ".*", ".**", ".`", "._", "!~~", ".`)"]),
        (3, [". Then", "? Élise", "! ¿Qué", "… Done", ".\" This", ".) Note", ". 42", "? ¡Ça"]),
        (1, ["Dr.", "No.", "e.g.", "J.", "St.", "U.S."]),
        (2, ["**Dr.", "*J.", "[e.g.", "`St.", "~~U.S.", "x*Dr.", "_Dr.", "`Dr`.", "[Dr](x).", "(Dr.)", "Dr.*)",
             "Smith**", "Smith*", "Smith_", "Smith`", "Smith~~", "Smith](x)"]),
        (4, ["*", "**", "_", "__", "~~", "`", "```", "<", ">", "<b>", "</b>", "<br>", "[", "![", "](x)", "]", "(", ")", "|", "#", "¿", "¡", "“", "”", "'"]),
        (1, ["<b `>", "<i *>", "![`](x)", "![_](x)", "[x](x`)", "<b ~~>"]),
        (2, ["\n", "\n\n", "\n- ", "\n1. ", "\n# ", "\n> ", "\n| ", "\n```\n", "\n\n---\n\n", "\r\n", "\u{2028}", "\u{000C}# ", "\u{0085}- "]),
        (1, ["https://x.y/z"]),
        (3, ["and then the next thing after that one", "which matters a lot more than it seems at first,", "so the call goes on and on for a while, and then"])
    ]

    static func reply(_ random: inout SeededRandom) -> String {
        let total = vocabulary.reduce(0) { $0 + $1.weight }
        let most = [12, 60, 60, 150, 150, 150, 150].randomElement(using: &random)!
        return (0..<Int.random(in: 1...most, using: &random)).map { _ in
            var roll = Int.random(in: 0..<total, using: &random)
            let group = vocabulary.first { group in
                defer { roll -= group.weight }
                return roll < group.weight
            }!
            return group.tokens.randomElement(using: &random)! + (Int.random(in: 0..<7, using: &random) < 5 ? " " : "")
        }.joined()
    }

    /// Where a reply `count` UTF-16 units long is cut as it arrives: every unit (when it's short), or a few places.
    static func cuts(_ count: Int, _ random: inout SeededRandom) -> [Int] {
        if count <= 300 && Int.random(in: 0..<10, using: &random) < 3 { return Array(1...max(count, 1)) }
        return Set((0..<Int.random(in: 0...16, using: &random)).map { _ in Int.random(in: 1...max(count, 1), using: &random) }).sorted()
    }

    /// JavaScript's whitespace (`\s`), which `trim` takes.
    static func isSpace(_ unit: UInt16) -> Bool {
        [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF].contains(unit) || (0x2000...0x200A).contains(unit)
    }

    static func isTrimmed(_ text: String) -> Bool {
        guard let first = text.utf16.first, let last = text.utf16.last else { return true }
        return !isSpace(first) && !isSpace(last)
    }

    /// A letter or digit in any script (`[\p{L}\p{N}]`).
    static func hasWord(_ text: String) -> Bool {
        text.unicodeScalars.contains {
            switch $0.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber, .otherNumber: true
            default: false
            }
        }
    }

    /// `parts` read `whole` once, in order: each is the next stretch of it, and nothing with a word in it is left between
    /// them or after the last.
    static func readsOnce(_ parts: [String], _ whole: String) -> Bool {
        let text = whole as NSString
        var at = 0
        for part in parts {
            let found = text.range(of: part, options: .literal, range: NSRange(location: at, length: text.length - at))
            guard found.location != NSNotFound, !hasWord(text.substring(with: NSRange(location: at, length: found.location - at))) else { return false }
            at = found.location + found.length
        }
        return !hasWord(text.substring(from: at))
    }

    @Test func aStreamedReplyIsReadAsItsWholeTextEachWordOnceHoweverItArrives() {
        var random = SeededRandom(seed: 0x5EED_0001)
        for _ in 0..<250 {
            let text = Self.reply(&random)
            let units = Array(text.utf16)
            var phrases = VoicePhraseStream()
            var sentences = SentenceStream()
            var said: [String] = []
            var taken: [String] = []
            for end in Self.cuts(units.count, &random) {
                let soFar = String(decoding: units.prefix(end), as: UTF16.self)
                said += phrases.take(soFar)
                taken += sentences.take(soFar)
            }
            said += phrases.rest(text)
            taken += sentences.rest(text)
            #expect(said.allSatisfy { Self.isTrimmed($0) && Self.hasWord($0) }, "\(text.debugDescription) read as \(said)")
            #expect(Self.readsOnce(said, VoiceText.speakable(text)), "\(text.debugDescription) read as \(said)")
            #expect(taken == VoiceText.sentences(VoiceText.speakable(text)), "\(text.debugDescription)")
        }
    }

    @Test func eachWordIsInOneSentenceOnceAndInOrder() {
        var random = SeededRandom(seed: 0x5EED_0002)
        for _ in 0..<300 {
            let text = Self.reply(&random)
            let parts = VoiceText.sentences(text)
            var spaced = false
            let normalized = String(decoding: text.utf16.compactMap { unit -> UInt16? in
                defer { spaced = Self.isSpace(unit) }
                return Self.isSpace(unit) ? (spaced ? nil : 0x20) : unit
            }, as: UTF16.self)
            #expect(parts.allSatisfy { Self.isTrimmed($0) && Self.hasWord($0) }, "\(text.debugDescription)")
            #expect(Self.readsOnce(parts, normalized), "\(text.debugDescription) cut into \(parts)")
        }
    }

    @Test func textJoinedAtASentenceEndSplitsThereAndEachSideAsItDoesAlone() {
        var random = SeededRandom(seed: 0x5EED_0003)
        let words = ["Call", "then", "the", "Note", "This", "it", "matters", "a", "b", "lot", "Élise", "ça", "Qué", "x", "Done", "42.", "3.14", "7",
                     ".", "?", "!", "…", ",", ". Then", "? Élise", "! ¿Qué", "Dr.", "No.", "e.g.", "J.", "U.S.", "\n"]
        let prose = { (random: inout SeededRandom) -> String in
            (0..<Int.random(in: 0...40, using: &random)).map { _ in words.randomElement(using: &random)! + (Bool.random(using: &random) ? " " : "") }.joined()
        }
        for _ in 0..<300 {
            let head = "\(prose(&random)) \(["Call", "then", "No", "a", "x", "matters", "Élise", "lot", "Done", "ça"].randomElement(using: &random)!)"
                + [".", "?", "!", "…", ".\"", ".)", "?!", "!”", ".’"].randomElement(using: &random)!
            let tail = "\(["Call", "Note", "This", "Élise", "¿Qué", "¡Ça", "Done", "Über", "“Then", "(Note", "\"It"].randomElement(using: &random)!) \(prose(&random))"
            #expect(VoiceText.sentences("\(head) \(tail)") == VoiceText.sentences(head) + VoiceText.sentences(tail), "\(head.debugDescription) + \(tail.debugDescription)")
        }
    }
}

/// SplitMix64: the same random cases on every run.
struct SeededRandom: RandomNumberGenerator {
    private var state: UInt64

    init(seed: UInt64) { state = seed }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
