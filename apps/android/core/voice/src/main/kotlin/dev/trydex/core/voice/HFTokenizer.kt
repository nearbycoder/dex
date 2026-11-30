package dev.trydex.core.voice

import dev.trydex.core.model.DexJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.Normalizer

/**
 * Pure-Kotlin HuggingFace `tokenizer.json` BPE tokenizer supporting both Reverb-TTS (Qwen2 BPE, pair-array merges)
 * and Whisper (GPT-2 byte-level BPE, string merges). Thread-safe once loaded.
 */
class HFTokenizer private constructor(
    val vocabSize: Int,
    private val normalizeNFC: Boolean,
    private val addPrefixSpace: Boolean,
    private val vocab: Map<String, Int>,
    private val idToToken: Map<Int, String>,
    private val specialIds: Set<Int>,
    private val addedTokens: Map<String, Int>,
    private val addedTrie: TrieNode,
    private val merges: Map<Pair<String, String>, Int>,
    private val splitRegex: Regex?,
) {
    private class TrieNode {
        val children = HashMap<Char, TrieNode>(4)
        var tokenId: Int? = null
    }

    fun tokenToId(token: String): Int? = vocab[token]

    fun idToTokenString(id: Int): String? = idToToken[id]

    /** Encodes [text] into BPE token IDs, matching added/special tokens verbatim before pre-tokenization. */
    fun encode(text: String): IntArray {
        if (text.isEmpty()) return IntArray(0)
        val ids = ArrayList<Int>(text.length)
        var chunkStart = 0
        var i = 0
        while (i < text.length) {
            val match = matchAddedToken(text, i)
            if (match != null) {
                if (i > chunkStart) {
                    encodePlainSegment(text.substring(chunkStart, i), ids)
                }
                ids.add(match.second)
                i += match.first
                chunkStart = i
            } else {
                i++
            }
        }
        if (chunkStart < text.length) {
            encodePlainSegment(text.substring(chunkStart), ids)
        }
        return IntArray(ids.size) { ids[it] }
    }

    /** Decodes token IDs back into a UTF-8 string (byte-level BPE). */
    fun decode(ids: IntArray, skipSpecialTokens: Boolean = true): String {
        val bytes = ByteArrayOutputStream(ids.size * 4)
        for (id in ids) {
            if (skipSpecialTokens && id in specialIds) continue
            val token = idToToken[id] ?: continue
            if (addedTokens.containsKey(token)) {
                bytes.write(token.toByteArray(Charsets.UTF_8))
                continue
            }
            for (ch in token) {
                val mapped = UNICODE_TO_BYTE[ch]
                if (mapped != null) {
                    bytes.write(mapped)
                } else {
                    bytes.write(ch.toString().toByteArray(Charsets.UTF_8))
                }
            }
        }
        return String(bytes.toByteArray(), Charsets.UTF_8)
    }

    private fun matchAddedToken(text: String, start: Int): Pair<Int, Int>? {
        var node = addedTrie
        var bestLen = -1
        var bestId = -1
        var idx = start
        while (idx < text.length) {
            val next = node.children[text[idx]] ?: break
            node = next
            idx++
            val id = node.tokenId
            if (id != null) {
                bestLen = idx - start
                bestId = id
            }
        }
        return if (bestLen > 0) bestLen to bestId else null
    }

    private fun encodePlainSegment(raw: String, out: MutableList<Int>) {
        var text = if (normalizeNFC) Normalizer.normalize(raw, Normalizer.Form.NFC) else raw
        if (addPrefixSpace && !text.startsWith(" ")) {
            text = " $text"
        }
        val pieces = if (splitRegex != null) {
            splitRegex.findAll(text).map { it.value }.toList()
        } else {
            listOf(text)
        }
        for (piece in pieces) {
            if (piece.isEmpty()) continue
            val utf8 = piece.toByteArray(Charsets.UTF_8)
            val symbols = ArrayList<String>(utf8.size)
            for (b in utf8) {
                symbols.add(BYTE_TO_UNICODE[b.toInt() and 0xFF].toString())
            }
            val merged = applyBPE(symbols)
            for (tok in merged) {
                vocab[tok]?.let { out.add(it) }
            }
        }
    }

    private fun applyBPE(symbols: List<String>): List<String> {
        if (symbols.size <= 1) return symbols
        var word = symbols
        while (word.size > 1) {
            var bestRank = Int.MAX_VALUE
            var bestPair: Pair<String, String>? = null
            for (i in 0 until word.size - 1) {
                val pair = word[i] to word[i + 1]
                val rank = merges[pair]
                if (rank != null && rank < bestRank) {
                    bestRank = rank
                    bestPair = pair
                }
            }
            val pair = bestPair ?: break
            val next = ArrayList<String>(word.size)
            var i = 0
            while (i < word.size) {
                if (i + 1 < word.size && word[i] == pair.first && word[i + 1] == pair.second) {
                    next.add(pair.first + pair.second)
                    i += 2
                } else {
                    next.add(word[i])
                    i++
                }
            }
            word = next
        }
        return word
    }

    companion object {
        private const val GPT2_PATTERN = """'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+"""
        private const val QWEN2_PATTERN = """(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"""

        private val BYTE_TO_UNICODE: CharArray = run {
            val bs = ArrayList<Int>(256)
            for (b in 33..126) bs.add(b)
            for (b in 161..172) bs.add(b)
            for (b in 174..255) bs.add(b)
            val cs = ArrayList(bs)
            var n = 0
            val present = bs.toHashSet()
            for (b in 0..255) {
                if (b !in present) {
                    bs.add(b)
                    cs.add(256 + n)
                    n++
                }
            }
            val map = CharArray(256)
            for (i in bs.indices) {
                map[bs[i]] = cs[i].toChar()
            }
            map
        }

        private val UNICODE_TO_BYTE: Map<Char, Int> = HashMap<Char, Int>(256).apply {
            for (b in 0..255) put(BYTE_TO_UNICODE[b], b)
        }

        fun fromFile(file: File): HFTokenizer = fromJson(file.readText(Charsets.UTF_8))

        fun fromJson(jsonText: String): HFTokenizer {
            val root = DexJson.parseToJsonElement(jsonText).jsonObject
            val model = root["model"]?.jsonObject ?: throw IllegalArgumentException("Invalid tokenizer.json: missing model")
            val rawVocab = model["vocab"]?.jsonObject ?: throw IllegalArgumentException("Invalid tokenizer.json: missing vocab")

            val normalizeNFC = (root["normalizer"] as? JsonObject)?.get("type")?.let { (it as? JsonPrimitive)?.contentOrNull } == "NFC"

            var regexPattern: String? = null
            var prefixSpace = false
            val pre = root["pre_tokenizer"] as? JsonObject
            if (pre != null) {
                val type = (pre["type"] as? JsonPrimitive)?.contentOrNull
                if (type == "ByteLevel") {
                    prefixSpace = (pre["add_prefix_space"] as? JsonPrimitive)?.booleanOrNull ?: false
                    if ((pre["use_regex"] as? JsonPrimitive)?.booleanOrNull != false) {
                        regexPattern = GPT2_PATTERN
                    }
                } else if (type == "Sequence") {
                    val list = pre["pretokenizers"] as? JsonArray
                    list?.forEach { elem ->
                        val item = elem as? JsonObject ?: return@forEach
                        when ((item["type"] as? JsonPrimitive)?.contentOrNull) {
                            "Split" -> {
                                val patternObj = item["pattern"] as? JsonObject
                                val pat = (patternObj?.get("Regex") as? JsonPrimitive)?.contentOrNull
                                if (!pat.isNullOrEmpty()) regexPattern = pat
                            }
                            "ByteLevel" -> {
                                prefixSpace = (item["add_prefix_space"] as? JsonPrimitive)?.booleanOrNull ?: false
                                if (regexPattern == null && (item["use_regex"] as? JsonPrimitive)?.booleanOrNull == true) {
                                    regexPattern = GPT2_PATTERN
                                }
                            }
                        }
                    }
                }
            }
            val splitRegex = regexPattern?.let { pat ->
                runCatching { Regex(pat) }.getOrElse { Regex(QWEN2_PATTERN) }
            }

            val vocabMap = HashMap<String, Int>(rawVocab.size + 2048)
            val reverseMap = HashMap<Int, String>(rawVocab.size + 2048)
            var maxId = -1
            for ((token, rawId) in rawVocab) {
                val id = (rawId as? JsonPrimitive)?.intOrNull ?: continue
                vocabMap[token] = id
                reverseMap[id] = token
                if (id > maxId) maxId = id
            }

            val specials = HashSet<Int>()
            val addedMap = HashMap<String, Int>()
            val trie = TrieNode()
            val rawAdded = root["added_tokens"] as? JsonArray
            rawAdded?.forEach { elem ->
                val obj = elem as? JsonObject ?: return@forEach
                val content = (obj["content"] as? JsonPrimitive)?.contentOrNull ?: return@forEach
                if (content.isEmpty()) return@forEach
                val id = (obj["id"] as? JsonPrimitive)?.intOrNull ?: return@forEach
                val isSpecial = (obj["special"] as? JsonPrimitive)?.booleanOrNull == true
                vocabMap[content] = id
                reverseMap[id] = content
                addedMap[content] = id
                if (isSpecial) specials.add(id)
                if (id > maxId) maxId = id

                var node = trie
                for (ch in content) {
                    node = node.children.getOrPut(ch) { TrieNode() }
                }
                node.tokenId = id
            }

            val mergeMap = HashMap<Pair<String, String>, Int>()
            val rawMerges = model["merges"] as? JsonArray
            rawMerges?.forEachIndexed { rank, elem ->
                when (elem) {
                    is JsonArray -> {
                        if (elem.size == 2) {
                            val a = (elem[0] as? JsonPrimitive)?.contentOrNull
                            val b = (elem[1] as? JsonPrimitive)?.contentOrNull
                            if (a != null && b != null) mergeMap[a to b] = rank
                        }
                    }
                    is JsonPrimitive -> {
                        val line = elem.contentOrNull ?: return@forEachIndexed
                        val sp = line.indexOf(' ')
                        if (sp > 0 && sp < line.length - 1) {
                            mergeMap[line.substring(0, sp) to line.substring(sp + 1)] = rank
                        }
                    }
                    else -> Unit
                }
            }

            return HFTokenizer(
                vocabSize = maxId + 1,
                normalizeNFC = normalizeNFC,
                addPrefixSpace = prefixSpace,
                vocab = vocabMap,
                idToToken = reverseMap,
                specialIds = specials,
                addedTokens = addedMap,
                addedTrie = trie,
                merges = mergeMap,
                splitRegex = splitRegex,
            )
        }
    }
}
