package dev.trydex.openui

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** Runs a Query or Mutation's tool (Dex: an app operation through DexAgent.runUiOperation). */
fun interface ToolProvider {
    suspend fun callTool(name: String, args: Map<String, Any?>): Any?
}

/** A tool that answered with an error (McpToolError). */
class ToolError(val text: String) : Exception("MCP tool error: ${text.ifEmpty { "Unknown error" }}")

class ToolNotFound(val toolName: String, val available: List<String> = emptyList()) : Exception("No handler for tool \"$toolName\"")

data class QueryNode(
    val statementId: String,
    val toolName: String,
    val args: Any?,
    val defaults: Any?,
    /** Evaluated `$variable` dependencies: part of the cache key, so a change refetches. */
    val deps: Any? = null,
    /** Auto-refresh interval, in seconds. */
    val refreshInterval: Double? = null,
    val complete: Boolean = true,
    /** Queries this one reads; it waits until each has a result. */
    val waitFor: List<String>? = null,
)

data class MutationNode(val statementId: String, val toolName: String)

/** What the queries show now: each statement's data (or defaults), and which are loading or failed. */
data class QuerySnapshot(
    val values: Map<String, Any?> = emptyMap(),
    val loading: List<String> = emptyList(),
    val refetching: List<String> = emptyList(),
    val errors: List<OpenUIError> = emptyList(),
)

/**
 * Query() fetching and caching, and Mutation() runs (runtime/queryManager.ts). Single-threaded: call it, and run its
 * scope, on one thread (the main thread in the app).
 */
class QueryManager(private val provider: ToolProvider?, private val scope: CoroutineScope) {
    private class QueryEntry(
        var toolName: String,
        var args: Any?,
        var defaults: Any?,
        var cacheKey: String,
        var prevCacheKey: String? = null,
        var loading: Boolean = false,
        var everFetched: Boolean = false,
        var refreshInterval: Double = 0.0,
        var timer: Job? = null,
        var needsRefetch: Boolean = false,
        var error: OpenUIError? = null,
        /** A query in [waitFor] has no result yet. */
        var waiting: Boolean = false,
        var waitFor: List<String>? = null,
    )

    private class MutationEntry(var toolName: String, var result: Map<String, Any?>, var error: OpenUIError? = null)

    /** [data] is [Undefined] until the first result (null is a result); [failed] when the last fetch failed. */
    private class CacheEntry(var data: Any? = Undefined, var inFlight: Boolean = false, var failed: Boolean = false)

    private val queries = LinkedHashMap<String, QueryEntry>()
    private val mutations = LinkedHashMap<String, MutationEntry>()
    private val cache = HashMap<String, CacheEntry>()
    private val fetchJobs = HashSet<Job>()
    private var disposed = false
    private var generation = 0

    // From evaluateStatements, to evaluate readers again when a result they read changes.
    private var statements: List<QueryStatement> = emptyList()
    private var toNode: ((QueryStatement) -> QueryNode)? = null
    private val nodes = HashMap<String, QueryNode>()
    /** Per reader: the results it read when its node was built. */
    private val seen = HashMap<String, Map<String, Any?>>()

    private val _snapshot = MutableStateFlow(QuerySnapshot())
    val snapshot: StateFlow<QuerySnapshot> = _snapshot.asStateFlow()
    private var snapshotJson = ""

    private fun cacheKey(toolName: String, args: Any?, deps: Any?): String =
        toolName + "::" + Js.stableStringify(args) + (if (Js.isNullish(deps)) "" else "::" + Js.stableStringify(deps))

    private fun rebuild(): Boolean {
        val values = LinkedHashMap<String, Any?>()
        val loading = ArrayList<String>()
        val refetching = ArrayList<String>()
        val errors = ArrayList<OpenUIError>()
        for ((id, q) in queries) {
            values[id] = result(id)
            if (isPending(id)) {
                loading += id
                if (q.everFetched) refetching += id
            }
            q.error?.let { errors += it }
        }
        for ((id, m) in mutations) {
            values[id] = m.result
            m.error?.let { errors += it }
        }
        val next = QuerySnapshot(values, loading, refetching, errors)
        val json = Js.json(values) + loading + refetching + errors
        if (json == snapshotJson) return false
        snapshotJson = json
        _snapshot.value = next
        return true
    }

    private fun queryError(statementId: String, toolName: String, error: Throwable) = when (error) {
        is ToolNotFound -> OpenUIError(
            source = "query", code = "tool-not-found", message = "Query tool \"$toolName\" not found", statementId = statementId,
            component = "Query", toolName = toolName,
            hint = error.available.takeIf { it.isNotEmpty() }?.let { "Available tools: ${it.joinToString(", ")}" },
        )
        is ToolError -> OpenUIError(
            source = "query", code = "mcp-error", message = "Query \"$toolName\" returned an error: ${error.text}",
            statementId = statementId, component = "Query", toolName = toolName,
        )
        else -> OpenUIError(
            source = "query", code = "tool-error", message = "Query \"$toolName\" failed: ${error.message ?: error}",
            statementId = statementId, component = "Query", toolName = toolName,
        )
    }

    private fun fetch(key: String, statementId: String) {
        val provider = provider ?: return
        val q = queries[statementId] ?: return
        val toolName = q.toolName
        @Suppress("UNCHECKED_CAST")
        val args = (q.args as? Map<String, Any?>) ?: emptyMap()
        val entry = cache.getOrPut(key) { CacheEntry() }
        entry.inFlight = true
        q.loading = true
        rebuild()
        val job = scope.launch {
            try {
                val data = provider.callTool(toolName, args)
                if (disposed) return@launch
                // Stale: the query was removed or its key changed.
                val current = queries[statementId]
                if (current == null || current.cacheKey != key) {
                    entry.inFlight = false
                    return@launch
                }
                entry.data = if (data === Undefined) null else data
                entry.failed = false
                current.everFetched = true
                for (other in queries.values) if (other.cacheKey == key) other.error = null
                // Clear prevCacheKey first, so cleanup doesn't see it as in use.
                current.prevCacheKey?.takeIf { it != key }?.let { previous ->
                    current.prevCacheKey = null
                    cleanup(previous)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Throwable) {
                // Every query on this key shares the failure.
                for ((id, other) in queries) {
                    if (other.cacheKey != key) continue
                    other.error = queryError(id, toolName, error)
                    entry.failed = true
                }
            } finally {
                entry.inFlight = false
                val current = queries[statementId]
                if (current != null && current.cacheKey == key) {
                    current.loading = false
                    rebuild()
                    if (current.needsRefetch && !disposed) {
                        current.needsRefetch = false
                        fetch(current.cacheKey, statementId)
                    }
                } else {
                    rebuild()
                }
                reevaluateReaders()
            }
        }
        fetchJobs += job
        job.invokeOnCompletion { fetchJobs -= job }
    }

    private fun cleanup(key: String) {
        if (queries.values.any { it.cacheKey == key || it.prevCacheKey == key }) return
        cache.remove(key)
    }

    /** A query statement evaluated with the current state and results (toQueryNode). */
    private fun toQueryNode(statement: QueryStatement, context: EvaluationContext): QueryNode {
        val deps = LinkedHashMap<String, Any?>()
        statement.deps?.forEach { ref -> deps[ref] = context.getState(ref) }
        return QueryNode(
            statementId = statement.statementId,
            toolName = statement.toolAst?.let { Js.toStr(Evaluator.evaluate(it, context)) } ?: "",
            args = statement.argsAst?.let { Evaluator.evaluate(it, context) },
            defaults = statement.defaultsAst?.let { Evaluator.evaluate(it, context) },
            deps = deps.ifEmpty { null },
            // As JavaScript compares and multiplies it: a numeric string ("30") is its number.
            refreshInterval = statement.refreshAst?.let { Evaluator.evaluate(it, context) }?.let { (it as? String)?.let(Js::numberOf) ?: it as? Double },
            complete = statement.complete,
            waitFor = statement.waitFor,
        )
    }

    private fun buildNode(statement: QueryStatement): QueryNode {
        val reads = HashMap<String, Any?>()
        statement.waitFor?.forEach { reads[it] = data(it) }
        val node = toNode!!(statement)
        seen[statement.statementId] = reads
        nodes[statement.statementId] = node
        return node
    }

    /**
     * Runs a parse result's query statements. A query that reads another's result waits for it and runs again when it
     * changes. [context] is read on every evaluation, so it must return live values.
     */
    fun evaluateStatements(next: List<QueryStatement>, context: EvaluationContext) {
        if (disposed) return
        statements = next
        toNode = { toQueryNode(it, context) }
        nodes.clear()
        seen.clear()
        applyNodes(next.map(::buildNode))
        reevaluateReaders()
    }

    private fun seenRead(reader: String, id: String): Any? {
        val reads = seen[reader] ?: return Undefined
        return if (reads.containsKey(id)) reads[id] else Undefined
    }

    /**
     * Evaluates again the readers whose waited-on result changed. Never for a query's own result, so it can't loop;
     * each round follows one link, and the bound stops cycles.
     */
    private fun reevaluateReaders() {
        for (round in 0..statements.size) {
            if (disposed || toNode == null) return
            val stale = statements.filter { s -> s.waitFor?.any { id -> !Js.strictEquals(data(id), seenRead(s.statementId, id)) } == true }
                .mapTo(HashSet()) { it.statementId }
            if (stale.isEmpty()) return
            applyNodes(statements.map { s -> if (s.statementId in stale) buildNode(s) else nodes.getValue(s.statementId) })
        }
    }

    /** Runs already evaluated queries. They don't wait for each other; see [evaluateStatements]. */
    fun evaluateQueries(queryNodes: List<QueryNode>) {
        statements = emptyList()
        toNode = null
        nodes.clear()
        seen.clear()
        applyNodes(queryNodes)
    }

    private fun applyNodes(queryNodes: List<QueryNode>) {
        if (disposed) return
        val active = queryNodes.map { it.statementId }.toSet()
        for ((id, q) in queries.entries.toList()) {
            if (id !in active) {
                q.timer?.cancel()
                queries.remove(id)
                cleanup(q.cacheKey)
                q.prevCacheKey?.let(::cleanup)
            }
        }
        for (node in queryNodes) {
            if (!node.complete) continue
            val key = cacheKey(node.toolName, node.args, node.deps)
            val existing = queries[node.statementId]
            if (existing != null) {
                var stalePrev: String? = null
                if (existing.cacheKey != key) {
                    stalePrev = existing.prevCacheKey?.takeIf { it != existing.cacheKey && it != key }
                    // Shown while the new key loads.
                    existing.prevCacheKey = existing.cacheKey
                }
                existing.toolName = node.toolName
                existing.args = node.args
                existing.defaults = node.defaults
                existing.cacheKey = key
                stalePrev?.let(::cleanup)
            } else {
                queries[node.statementId] = QueryEntry(node.toolName, node.args, node.defaults, key)
            }
            val q = queries.getValue(node.statementId)
            q.waitFor = node.waitFor
            q.waiting = node.waitFor?.any { data(it) === Undefined } ?: false
            if (q.waiting) continue

            val entry = cache[key]
            val settled = entry != null && (entry.data !== Undefined || entry.failed)
            if (provider != null && !settled && entry?.inFlight != true) fetch(key, node.statementId)

            val interval = node.refreshInterval?.takeIf { it.isFinite() } ?: 0.0
            if (interval != q.refreshInterval) {
                q.timer?.cancel()
                q.timer = null
                if (interval > 0) {
                    q.timer = scope.launch {
                        while (isActive) {
                            delay((interval * 1000).toLong().coerceAtLeast(1_000))
                            if (disposed || provider == null) break
                            if (q.waiting) continue
                            if (cache[q.cacheKey]?.inFlight != true) fetch(q.cacheKey, node.statementId)
                        }
                    }
                }
                q.refreshInterval = interval
            }
        }
        rebuild()
    }

    /** The fetched result, or the previous one while refetching; [Undefined] before the first (getData). */
    private fun data(statementId: String): Any? {
        val q = queries[statementId] ?: return Undefined
        val current = cache[q.cacheKey]
        val data = if (current == null) Undefined else current.data
        if (data !== Undefined || q.prevCacheKey == null) return data
        val previous = cache[q.prevCacheKey!!] ?: return Undefined
        return previous.data
    }

    /** Loading, or waiting on a pending query. */
    private fun isPending(statementId: String, visited: MutableSet<String> = HashSet()): Boolean {
        val q = queries[statementId] ?: return false
        if (!visited.add(statementId)) return false
        return q.loading || (q.waiting && q.waitFor.orEmpty().any { isPending(it, visited) })
    }

    fun result(statementId: String): Any? {
        val q = queries[statementId] ?: return null
        val data = data(statementId)
        return if (data !== Undefined) data else q.defaults
    }

    fun isLoading(statementId: String) = isPending(statementId)

    /** Refetches the given queries (all with none). */
    fun invalidate(statementIds: List<String>? = null) {
        if (disposed || provider == null) return
        val targets = if (statementIds.isNullOrEmpty()) queries.keys.toList() else statementIds.filter { it in queries }
        for (id in targets) {
            // A waiting query runs when its inputs arrive.
            val q = queries[id]?.takeUnless { it.waiting } ?: continue
            if (cache[q.cacheKey]?.inFlight == true) q.needsRefetch = true else fetch(q.cacheKey, id)
        }
    }

    fun registerMutations(nodes: List<MutationNode>) {
        val active = nodes.map { it.statementId }.toSet()
        mutations.keys.retainAll(active)
        for (node in nodes) {
            val existing = mutations[node.statementId]
            if (existing != null) {
                if (existing.toolName != node.toolName) {
                    existing.toolName = node.toolName
                    existing.result = mapOf("status" to "idle", "data" to null, "error" to null)
                    existing.error = null
                }
            } else {
                mutations[node.statementId] = MutationEntry(node.toolName, mapOf("status" to "idle"))
            }
        }
        rebuild()
    }

    /** Runs a mutation; false if it failed, was already running, or the UI went away. */
    suspend fun fireMutation(statementId: String, args: Map<String, Any?>, refresh: List<String>? = null): Boolean {
        val provider = provider ?: return false
        if (disposed) return false
        val m = mutations[statementId] ?: return false
        if (m.result["status"] == "loading") return false
        val gen = generation
        m.result = mapOf("status" to "loading")
        rebuild()
        var ok = false
        try {
            val data = provider.callTool(m.toolName, args)
            if (disposed || gen != generation) return false
            m.result = mapOf("status" to "success", "data" to data)
            m.error = null
            ok = true
        } catch (error: CancellationException) {
            throw error
        } catch (error: Throwable) {
            if (disposed || gen != generation) return false
            val message = error.message ?: error.toString()
            m.result = mapOf("status" to "error", "error" to message)
            m.error = when (error) {
                is ToolNotFound -> OpenUIError(
                    "mutation", "tool-not-found", "Mutation tool \"${m.toolName}\" not found", statementId, "Mutation", toolName = m.toolName,
                    hint = error.available.takeIf { it.isNotEmpty() }?.let { "Available tools: ${it.joinToString(", ")}" },
                )
                is ToolError -> OpenUIError("mutation", "mcp-error", "Mutation \"${m.toolName}\" returned an error: ${error.text}", statementId, "Mutation", toolName = m.toolName)
                else -> OpenUIError("mutation", "tool-error", "Mutation \"${m.toolName}\" failed: $message", statementId, "Mutation", toolName = m.toolName)
            }
        }
        rebuild()
        if (ok && !refresh.isNullOrEmpty()) invalidate(refresh)
        return ok
    }

    fun mutationResult(statementId: String): Map<String, Any?>? = mutations[statementId]?.result

    fun dispose() {
        disposed = true
        generation++
        fetchJobs.toList().forEach { it.cancel() }
        fetchJobs.clear()
        for (q in queries.values) {
            q.timer?.cancel()
            q.timer = null
            q.refreshInterval = 0.0
            q.loading = false
            q.needsRefetch = false
        }
        mutations.clear()
    }
}
