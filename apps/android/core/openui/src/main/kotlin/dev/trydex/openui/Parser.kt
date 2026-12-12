package dev.trydex.openui

/** A Query() statement's args, kept as AST for the runtime. */
data class QueryStatement(
    val statementId: String,
    val toolAst: Ast?,
    val argsAst: Ast?,
    val defaultsAst: Ast?,
    val refreshAst: Ast?,
    /** The `$variables` its args read (aliases resolved): part of its cache key, so a change refetches. */
    val deps: List<String>?,
    val complete: Boolean,
    /** Queries whose results its tool name or args read: it runs only once each has a result. */
    val waitFor: List<String>? = null,
)

data class MutationStatement(val statementId: String, val toolAst: Ast?, val argsAst: Ast?)

data class ParseMeta(
    val incomplete: Boolean,
    val unresolved: List<String>,
    val orphaned: List<String>,
    val statementCount: Int,
    val errors: List<ValidationError>,
)

/** One parse of a program (ParseResult). */
data class ParseResult(
    val root: ElementNode?,
    /** Set when the entry picks a component at runtime (`root = $t ? A : B`). */
    val rootExpression: Ast? = null,
    val meta: ParseMeta,
    /** `$variable` declarations and their defaults. */
    val stateDeclarations: Map<String, Any?>,
    val queryStatements: List<QueryStatement>,
    val mutationStatements: List<MutationStatement>,
)

/** Parses OpenUI Lang (parser/parser.ts). */
class OpenUIParser(private val catalog: Catalog) {
    private sealed interface Statement {
        val id: String
        data class Value(override val id: String, val expr: Ast) : Statement
        data class State(override val id: String, val init: Ast) : Statement
        data class Query(override val id: String, val args: List<Ast>, val expr: Ast) : Statement
        data class Mutation(override val id: String, val args: List<Ast>, val expr: Ast) : Statement
    }

    private class PartialRef(val name: String, val statements: Set<Statement>)

    fun parse(input: String): ParseResult {
        val trimmed = preprocess(input)
        if (trimmed.isEmpty()) return empty()
        val closed = Statements.autoClose(trimmed)
        val raw = Statements.split(Lexer.tokenize(closed.text))
        if (raw.isEmpty()) return empty(closed.wasIncomplete)
        val map = LinkedHashMap<String, Statement>()
        for (s in raw) {
            // Re-declaring a name replaces it but keeps its first position, as a JS Map does.
            map[s.id] = classify(s, ExpressionParser.parse(s.tokens))
        }
        return build(map, closed.wasIncomplete, map.size)
    }

    private fun empty(incomplete: Boolean = true) =
        ParseResult(null, null, ParseMeta(incomplete, emptyList(), emptyList(), 0, emptyList()), emptyMap(), emptyList(), emptyList())

    private fun classify(raw: Statements.Raw, expr: Ast): Statement {
        if (expr is Ast.Comp && expr.name == Builtins.QUERY) return Statement.Query(raw.id, expr.args, expr)
        if (expr is Ast.Comp && expr.name == Builtins.MUTATION) return Statement.Mutation(raw.id, expr.args, expr)
        if (raw.idType == T.StateVar) return Statement.State(raw.id, expr)
        return Statement.Value(raw.id, expr)
    }

    /** The `$variables` an expression reads (collectQueryDeps). */
    private fun queryDeps(node: Ast?): List<String> {
        if (node == null) return emptyList()
        val refs = LinkedHashSet<String>()
        Ast.walk(node) { if (it is Ast.StateRef) refs += it.n }
        return refs.toList()
    }

    /** The queries whose results the expressions read: RuntimeRefs to a Query (collectQueryReads). */
    private fun queryReads(vararg nodes: Ast?): List<String> {
        val reads = LinkedHashSet<String>()
        for (node in nodes) {
            if (node == null) continue
            Ast.walk(node) { if (it is Ast.RuntimeRef && it.refType == "query") reads += it.n }
        }
        return reads.toList()
    }

    /**
     * Queries that read each other's results, directly or around a loop, can never run first. Returns each loop (a
     * query that reads itself is one), its members in statement order (findQueryCycles).
     */
    private fun queryCycles(queries: List<QueryStatement>): List<List<String>> {
        val order = HashMap<String, Int>()
        queries.forEachIndexed { i, q -> order[q.statementId] = i }
        val reads = HashMap<String, List<String>>()
        for (q in queries) reads[q.statementId] = q.waitFor ?: emptyList()
        val done = HashSet<String>()
        val path = ArrayList<String>()
        val cycles = ArrayList<List<String>>()
        fun visit(id: String) {
            path += id
            for (dep in reads.getValue(id)) {
                val at = path.indexOf(dep)
                if (at >= 0) cycles += path.subList(at, path.size).sortedBy { order.getValue(it) }
                else if (reads.containsKey(dep) && dep !in done) visit(dep)
            }
            path.removeAt(path.size - 1)
            done += id
        }
        for (q in queries) if (q.statementId !in done) visit(q.statementId)
        return cycles
    }

    /**
     * A state default is evaluated once, with the defaults declared above it; query results read as null. Library
     * functions and actions only exist in the client, so a default that calls one is null (stateDefault).
     */
    private fun stateDefault(value: Any?, declared: Map<String, Any?>): Any? = when (value) {
        is Ast -> if (onlyBuiltinFunctions(value)) {
            Evaluator.evaluate(value, EvaluationContext(getState = { name -> declared[name].takeUnless { Js.isNullish(it) } }, resolveRef = { null }))
        } else null
        is List<*> -> value.map { stateDefault(it, declared) }
        is Map<*, *> -> LinkedHashMap<String, Any?>().apply { for ((k, v) in value) put(k.toString(), stateDefault(v, declared)) }
        else -> value
    }

    /** True when every call in the expression is a built-in function such as @Count or @Round. */
    private fun onlyBuiltinFunctions(node: Ast): Boolean {
        var ok = true
        Ast.walk(node) { if (it is Ast.Comp && Builtins.CALLS[it.name]?.kind != "function") ok = false }
        return ok
    }

    private fun isComponentCall(node: Ast?): Boolean =
        node is Ast.Comp && !node.fn && !Builtins.isBuiltin(node.name) && !Builtins.isReserved(node.name)

    private fun pickEntry(map: Map<String, Statement>): Pair<String, Boolean>? {
        if (map.containsKey("root")) return "root" to false
        for (s in map.values) {
            if (s is Statement.Value && isComponentCall(s.expr) && (s.expr as Ast.Comp).name == catalog.root) return s.id to true
        }
        return null
    }

    private fun resolvesToComponentCall(start: Ast?, syms: Map<String, Ast>): Boolean {
        var node = start
        val seen = HashSet<String>()
        while (node is Ast.Ref && seen.add(node.n)) node = syms[node.n]
        return isComponentCall(node)
    }

    private fun containsComponent(node: Ast): Boolean {
        var found = false
        Ast.walk(node) { if (isComponentCall(it)) found = true }
        return found
    }

    private fun build(map: Map<String, Statement>, incomplete: Boolean, count: Int, partialRef: PartialRef? = null): ParseResult {
        val entry = pickEntry(map)
        val syms = LinkedHashMap<String, Ast>()
        for ((id, s) in map) {
            val expr = when (s) {
                is Statement.State -> s.init
                is Statement.Value -> s.expr
                is Statement.Query -> s.expr
                is Statement.Mutation -> s.expr
            }
            syms[id] = expr
            // Component calls get ids, so a "where did this come from" view can name them: the statement's own call
            // its name, an inline one its position. lang-core stamps each parsed expression once; stamping again
            // gives the same ids, since a statement's expression is never reused under another name.
            var n = 0
            Ast.walk(expr) { node ->
                if (isComponentCall(node)) (node as Ast.Comp).componentId = if (node === expr) id else "$id.${n++}"
            }
        }
        val unreached = LinkedHashSet<String>()
        for ((id, s) in map) {
            if (id == entry?.first) continue
            if (s !is Statement.Value) continue
            unreached += id
        }
        val ctx = MaterializeCtx(syms, catalog, ArrayList(), ArrayList(), HashSet(), incomplete, entry?.first, unreached)
        var root: ElementNode? = null
        var rootExpression: Ast? = null
        if (entry != null) {
            val materialized = Materialize.value(syms.getValue(entry.first), ctx)
            if (materialized is ElementNode) {
                root = Materialize.withStatementId(materialized, entry.first)
            } else if (materialized is Ast && containsComponent(materialized)) {
                rootExpression = materialized
            }
        }

        val states = LinkedHashMap<String, Any?>()
        val queries = ArrayList<QueryStatement>()
        val mutations = ArrayList<MutationStatement>()
        for (s in map.values) {
            when (s) {
                is Statement.State -> states[s.id] = stateDefault(Materialize.value(s.init, ctx), states)
                is Statement.Query -> {
                    val args = Materialize.withStatement(ctx, s.id) { s.args.map { Materialize.expr(it, ctx) } }
                    // Aliases can hide state reads that the raw statement doesn't show.
                    val deps = queryDeps(args.getOrNull(1))
                    val waitFor = queryReads(args.getOrNull(0), args.getOrNull(1))
                    queries += QueryStatement(
                        s.id, args.getOrNull(0), args.getOrNull(1), args.getOrNull(2), args.getOrNull(3),
                        deps.ifEmpty { null }, true, waitFor.ifEmpty { null },
                    )
                }
                is Statement.Mutation -> {
                    val args = Materialize.withStatement(ctx, s.id) { s.args.map { Materialize.expr(it, ctx) } }
                    mutations += MutationStatement(s.id, args.getOrNull(0), args.getOrNull(1))
                }
                is Statement.Value -> Unit
            }
        }
        // A query waits for the queries it reads; a group that reads each other can never start.
        for (cycle in queryCycles(queries)) {
            Materialize.withStatement(ctx, cycle[0]) { Validation.push(ctx, "Query", "", Validation.Issue.QueryCycle(cycle)) }
        }
        // Any $variable used but not declared gets a null default.
        for (s in map.values) {
            val nodes = when (s) {
                is Statement.State -> listOf(s.init)
                is Statement.Value -> listOf(s.expr)
                is Statement.Query -> s.args
                is Statement.Mutation -> s.args
            }
            for (node in nodes) for (dep in queryDeps(node)) {
                if (dep == partialRef?.name && s in partialRef.statements) continue
                if (!states.containsKey(dep)) states[dep] = null
            }
        }

        ctx.currentStatementId = entry?.first
        val component = catalog.root ?: ""
        when {
            entry == null -> Validation.push(ctx, component, "", Validation.Issue.NoRoot("missing"))
            root == null && rootExpression == null && !resolvesToComponentCall(syms[entry.first], syms) ->
                Validation.push(ctx, component, "", Validation.Issue.NoRoot("not-component"))
            entry.second -> Validation.push(ctx, component, "", Validation.Issue.NoRoot(if (root != null) "fallback" else "missing"))
        }
        val orphaned = if (entry != null) unreached.toList() else emptyList()
        return ParseResult(
            root = root,
            rootExpression = rootExpression,
            meta = ParseMeta(incomplete, ctx.unresolved.toList(), orphaned, count, ctx.errors.toList()),
            stateDeclarations = states,
            queryStatements = queries,
            mutationStatements = mutations,
        )
    }

    /**
     * An incremental parser for a program that's still streaming in: completed statements are parsed once and
     * cached; the trailing statement is closed up and parsed on every update (createStreamParser).
     */
    inner class Stream {
        private var buffer = ""
        private var cleaned = ""
        private var completedEnd = 0
        private val completed = LinkedHashMap<String, Statement>()
        private var completedCount = 0

        private fun add(text: String) {
            val t = Js.trim(text)
            if (t.isEmpty()) return
            for (s in Statements.split(Lexer.tokenize(t))) {
                completed[s.id] = classify(s, ExpressionParser.parse(s.tokens))
                completedCount++
            }
        }

        private fun refresh() {
            val next = preprocess(buffer)
            if (!next.startsWith(cleaned.substring(0, minOf(completedEnd, cleaned.length)))) {
                completedEnd = 0
                completed.clear()
                completedCount = 0
            }
            cleaned = next
        }

        private fun scan(): Int {
            var depth = 0
            var ternaryDepth = 0
            var inString: Char? = null
            var escape = false
            var start = completedEnd
            var i = completedEnd
            while (i < cleaned.length) {
                val c = cleaned[i]
                if (escape) {
                    escape = false
                    i++
                    continue
                }
                if (c == '\\' && inString != null) {
                    escape = true
                    i++
                    continue
                }
                if (inString != null) {
                    if (c == inString) inString = null
                    i++
                    continue
                }
                when {
                    c == '"' || c == '\'' -> inString = c
                    c == '(' || c == '[' || c == '{' -> depth++
                    c == ')' || c == ']' || c == '}' -> depth = maxOf(0, depth - 1)
                    c == '?' && depth == 0 -> ternaryDepth++
                    c == ':' && depth == 0 && ternaryDepth > 0 -> ternaryDepth--
                    c == '\n' && depth <= 0 && ternaryDepth <= 0 -> {
                        var peek = i + 1
                        while (peek < cleaned.length && cleaned[peek] in " \t\r\n") peek++
                        if (peek < cleaned.length && (cleaned[peek] == '?' || (cleaned[peek] == ':' && ternaryDepth > 0))) {
                            i++
                            continue
                        }
                        val t = Js.trim(cleaned.substring(start, i))
                        if (t.isNotEmpty()) add(t)
                        start = i + 1
                        completedEnd = i + 1
                    }
                }
                i++
            }
            return start
        }

        fun result(complete: Boolean = false): ParseResult {
            refresh()
            val pendingStart = scan()
            val pending = Js.trim(cleaned.substring(minOf(pendingStart, cleaned.length)))
            if (pending.isEmpty()) {
                if (completedCount == 0) return empty()
                return build(completed, false, completedCount)
            }
            val closed = Statements.autoClose(pending)
            val raw = Statements.split(Lexer.tokenize(closed.text))
            if (raw.isEmpty()) {
                if (completedCount == 0) return empty(closed.wasIncomplete)
                return build(completed, closed.wasIncomplete, completedCount)
            }
            val all = LinkedHashMap(completed)
            val pendingStatements: MutableSet<Statement> = Collections.newSetFromMap(java.util.IdentityHashMap())
            for (s in raw) {
                if (completed.containsKey(s.id) && closed.wasIncomplete) continue
                val statement = classify(s, ExpressionParser.parse(s.tokens))
                all[s.id] = statement
                pendingStatements += statement
            }
            // A `$name` ending the text may still be growing (`$d` of `$dishes`).
            val tail = if (complete) null else TAIL_STATE_REF.find(buffer)?.value
            val tailName = tail?.takeIf {
                pending.endsWith(it) && !Regex(Regex.escape(it) + "(?!\\w)").containsMatchIn(pending.dropLast(it.length))
            }
            return build(all, closed.wasIncomplete, completedCount + raw.size, tailName?.let { PartialRef(it, pendingStatements) })
        }

        fun push(chunk: String, complete: Boolean = false): ParseResult {
            buffer += chunk
            return result(complete)
        }

        /** Sets the whole text so far; a text that isn't a continuation starts over. */
        fun set(text: String, complete: Boolean = false): ParseResult {
            if (text.length < buffer.length || !text.startsWith(buffer)) reset()
            buffer = text
            return result(complete)
        }

        private fun reset() {
            buffer = ""
            cleaned = ""
            completedEnd = 0
            completed.clear()
            completedCount = 0
        }
    }

    fun stream() = Stream()

    companion object {
        private val TAIL_STATE_REF = Regex("\\$\\w+\\z")

        /** JavaScript's `\s`: wider than Java's, which leaves out no-break and other Unicode spaces. */
        private const val SPACE = "[\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]"

        /** Text that starts an OpenUI Lang statement (`name =` or `$name =`). */
        private val STATEMENT_START = Regex("^$SPACE*\\$?[A-Za-z_]\\w*$SPACE*=(?!=)")

        /**
         * A line that starts with ```, then an optional tag and the rest of the line. JavaScript's `.` and `$` (no
         * line terminator but the end) are spelled out, since Java's differ.
         */
        private val FENCE_LINE = Regex("^[ \\t]*```[ \\t]*([\\w.+-]*)[ \\t]*([^\\n\\r\\u2028\\u2029]*?)[ \\t]*\\r?\\z")

        /** Code on a fence opener's line (```openui root = ... or ```root = ...), or null. */
        private fun openerCode(tag: String, rest: String): String? {
            if (STATEMENT_START.containsMatchIn(rest)) return rest
            if (tag.isNotEmpty() && rest.startsWith("=") && !rest.startsWith("==")) return "$tag $rest"
            return null
        }

        /** String and bracket state after a line of code: an open "..." string, and the bracket depth. */
        private class CodeScan(var open: Boolean = false, var depth: Int = 0)

        private fun scanCode(line: String, state: CodeScan) {
            var i = 0
            while (i < line.length) {
                val c = line[i]
                if (state.open) {
                    if (c == '\\') i++ else if (c == '"') state.open = false
                } else if (c == '"') {
                    state.open = true
                } else if (c == '(' || c == '[' || c == '{') {
                    state.depth++
                } else if ((c == ')' || c == ']' || c == '}') && state.depth > 0) {
                    state.depth--
                }
                i++
            }
        }

        /** Whether a block's first code line (after blank and comment lines) starts a statement. */
        private fun startsProgram(block: String): Boolean {
            // Skips `^(\s*(\/\/|#)[^\n]*\n)+` by hand: Java runs that regex recursively, deep for long input.
            var start = 0
            while (true) {
                var i = start
                while (i < block.length && Js.isSpace(block[i])) i++
                val comment = i < block.length && (block[i] == '#' || (block[i] == '/' && block.getOrNull(i + 1) == '/'))
                if (!comment) break
                val newline = block.indexOf('\n', i)
                if (newline < 0) break
                start = newline + 1
            }
            return STATEMENT_START.containsMatchIn(block.substring(start))
        }

        /** The program inside markdown code fences, or the input when no fence holds one (stripFences). */
        fun stripFences(input: String): String {
            if (!input.contains("```")) return input // no fence anywhere: nothing to extract
            val blocks = ArrayList<String>()
            val outside = ArrayList<String>()
            var body: ArrayList<String>? = null
            var script = false
            val scan = CodeScan()
            for (line in input.split("\n")) {
                val fence = if (scan.open) null else FENCE_LINE.find(line)
                if (fence == null) {
                    if (script) continue
                    (body ?: outside) += line
                    // Code lines are scanned for strings: every line inside a fence, and outside one a statement and
                    // its continuation lines, so a quote in prose like `5"` is harmless.
                    if (scan.open || scan.depth > 0 || body != null || STATEMENT_START.containsMatchIn(line)) scanCode(line, scan)
                    continue
                }
                scan.depth = 0 // a fence line ends any statement
                val tag = fence.groupValues[1]
                val rest = fence.groupValues[2]
                if (body != null) {
                    // Any fence line closes an open fence; what follows it on that line is ignored.
                    if (!script) blocks += body.joinToString("\n")
                    body = null
                    script = false
                    continue
                }
                if (rest.contains("```")) continue // a ``` pair on one line is inline code in prose
                val code = openerCode(tag, rest)
                script = tag.lowercase() == "openui-js"
                body = if (code == null) ArrayList() else arrayListOf(code)
            }
            if (body != null && !script) blocks += body.joinToString("\n") // unterminated (streaming)
            if (blocks.any { startsProgram(it) }) return blocks.joinToString("\n")
            // No fence starts a program: use an unfenced program (a stray closing ```, or ```js helpers).
            val unfenced = outside.any { STATEMENT_START.containsMatchIn(it) }
            return if (unfenced || blocks.all { Js.trim(it).isEmpty() }) outside.joinToString("\n") else blocks.joinToString("\n")
        }

        /** Drops `//` and `#` line comments outside strings. */
        fun stripComments(input: String): String {
            if ("//" !in input && '#' !in input) return input
            var inString: Char? = null
            return input.split("\n").joinToString("\n") { line ->
                var i = 0
                var cut: String? = null
                while (i < line.length) {
                    val c = line[i]
                    if (inString != null) {
                        if (c == '\\' && i + 1 < line.length) {
                            i += 2
                            continue
                        }
                        if (c == inString) inString = null
                        i++
                        continue
                    }
                    if (c == '"' || c == '\'') {
                        inString = c
                        i++
                        continue
                    }
                    if (c == '/' && line.getOrNull(i + 1) == '/') {
                        cut = Js.trimEnd(line.substring(0, i))
                        break
                    }
                    if (c == '#') {
                        cut = Js.trimEnd(line.substring(0, i))
                        break
                    }
                    i++
                }
                cut ?: line
            }
        }

        fun preprocess(input: String): String = Js.trim(stripComments(stripFences(Js.trim(input))))
    }
}

private typealias Collections = java.util.Collections

/** The result as lang-core writes it with JSON.stringify (for goldens and debugging). */
fun ParseResult.toJson(): kotlinx.serialization.json.JsonObject {
    fun s(value: String?) = value?.let { kotlinx.serialization.json.JsonPrimitive(it) } ?: kotlinx.serialization.json.JsonNull
    fun ast(node: Ast?) = node?.toJson() ?: kotlinx.serialization.json.JsonNull
    return kotlinx.serialization.json.buildJsonObject {
        put("root", root?.toJson() ?: kotlinx.serialization.json.JsonNull)
        rootExpression?.let { put("rootExpression", it.toJson()) }
        put("meta", kotlinx.serialization.json.buildJsonObject {
            put("incomplete", kotlinx.serialization.json.JsonPrimitive(meta.incomplete))
            put("unresolved", kotlinx.serialization.json.JsonArray(meta.unresolved.map { s(it) }))
            put("orphaned", kotlinx.serialization.json.JsonArray(meta.orphaned.map { s(it) }))
            put("statementCount", kotlinx.serialization.json.JsonPrimitive(meta.statementCount))
            put("errors", kotlinx.serialization.json.JsonArray(meta.errors.map { e ->
                kotlinx.serialization.json.buildJsonObject {
                    put("code", s(e.code))
                    put("component", s(e.component))
                    put("path", s(e.path))
                    put("message", s(e.message))
                    e.statementId?.let { put("statementId", s(it)) }
                    e.severity?.let { put("severity", s(it)) }
                }
            }))
        })
        put("stateDeclarations", Js.toJson(stateDeclarations))
        put("queryStatements", kotlinx.serialization.json.JsonArray(queryStatements.map { q ->
            kotlinx.serialization.json.buildJsonObject {
                put("statementId", s(q.statementId))
                put("toolAST", ast(q.toolAst))
                put("argsAST", ast(q.argsAst))
                put("defaultsAST", ast(q.defaultsAst))
                put("refreshAST", ast(q.refreshAst))
                q.deps?.let { deps -> put("deps", kotlinx.serialization.json.JsonArray(deps.map { s(it) })) }
                q.waitFor?.let { waitFor -> put("waitFor", kotlinx.serialization.json.JsonArray(waitFor.map { s(it) })) }
                put("complete", kotlinx.serialization.json.JsonPrimitive(q.complete))
            }
        }))
        put("mutationStatements", kotlinx.serialization.json.JsonArray(mutationStatements.map { m ->
            kotlinx.serialization.json.buildJsonObject {
                put("statementId", s(m.statementId))
                put("toolAST", ast(m.toolAst))
                put("argsAST", ast(m.argsAst))
            }
        }))
    }
}
