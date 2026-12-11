package dev.trydex.openui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject

/**
 * A component library, compiled from the JSON Schema `openui generate --spec` writes (`schema` in openui-spec.json):
 * each component's params in positional order, the call registry (built-ins plus the library's functions and
 * actions), and which props bind two-way (`$binding<…>` in the signatures).
 */
class Catalog(
    val root: String?,
    val components: Map<String, List<ParamDef>>,
    val calls: Map<String, CallDef>,
    /** Library function schemas (`{ params, returns }`), by name. */
    val functions: Map<String, Map<String, Any?>>,
    /** Library action schemas (`{ params }`), by name. */
    val actions: Map<String, Map<String, Any?>>,
    /** Props each component binds two-way to a `$variable`. */
    val reactive: Map<String, Set<String>>,
    /** Each component's JSON Schema, for hints. */
    val schemas: Map<String, Map<String, Any?>>,
) {
    fun isReactive(component: String, prop: String) = reactive[component]?.contains(prop) == true

    companion object {
        private val ACTION_DEFS = listOf("ActionExpression", "OpenUrl", "ToAssistant")
        private val SCHEMA_N = Regex("__schema\\d+")
        private val BINDING = Regex("(\\w+)\\??:\\s*\\\$binding<")

        /** Reads openui-spec.json: its `root`, `schema`, and `components` (for the binding signatures). */
        fun fromSpec(specJson: String): Catalog {
            val spec = Json.parseToJsonElement(specJson).jsonObject
            val schema = Js.obj(Js.fromJson(spec["schema"]))!!
            val reactive = spec["components"]?.jsonObject?.mapValues { (_, value) ->
                val signature = Js.toStr(Js.get(Js.fromJson(value), "signature"))
                BINDING.findAll(signature).map { it.groupValues[1] }.toSet()
            }?.filterValues { it.isNotEmpty() } ?: emptyMap()
            return compile(schema, (Js.fromJson(spec["root"]) as? String), reactive)
        }

        fun compile(schema: Map<String, Any?>, root: String?, reactive: Map<String, Set<String>> = emptyMap()): Catalog {
            val defsSchema = Js.obj(schema["\$defs"]) ?: emptyMap()
            val componentNames = Js.obj(schema["properties"])?.keys
            val functions = Js.obj(schema["functions"])?.mapValues { Js.obj(it.value) ?: emptyMap() } ?: emptyMap()
            val actions = Js.obj(schema["actions"])?.mapValues { Js.obj(it.value) ?: emptyMap() } ?: emptyMap()
            // Action $defs (ActionExpression, OpenUrl, custom actions) and named prop types (e.g. Format) are data
            // shapes, never components.
            val defs = LinkedHashMap<String, Any?>()
            val actionNames = ACTION_DEFS + actions.keys
            for ((name, body) in defsSchema) {
                // zod names an untagged recursive type (a z.lazy prop) __schema0; validation doesn't follow it.
                if (SCHEMA_N.matches(name)) continue
                val isData = if (componentNames != null) name !in componentNames else name in actionNames
                if (isData) defs["#/\$defs/$name"] = body
            }
            val components = LinkedHashMap<String, List<ParamDef>>()
            val schemas = LinkedHashMap<String, Map<String, Any?>>()
            for ((name, def) in defsSchema) {
                // Skip non-component defs (zod's hoisted recursive schemas, action shapes).
                if (if (componentNames != null) name !in componentNames else defs.containsKey("#/\$defs/$name")) continue
                val body = Js.obj(def) ?: continue
                components[name] = params(body, defs)
                schemas[name] = body
            }
            val calls = LinkedHashMap(Builtins.CALLS)
            for ((name, fn) in functions) calls[name] = CallDef("function", params(Js.obj(fn["params"]) ?: emptyMap(), defs))
            for ((name, action) in actions) calls[name] = CallDef("action", params(Js.obj(action["params"]) ?: emptyMap(), defs))
            return Catalog(root, components, calls, functions, actions, reactive, schemas)
        }

        private fun params(def: Map<String, Any?>, defs: Map<String, Any?>): List<ParamDef> {
            val properties = Js.obj(def["properties"]) ?: emptyMap()
            val required = (def["required"] as? List<*>)?.map { it.toString() } ?: emptyList()
            return properties.map { (key, property) ->
                val schema = if (defs.isNotEmpty()) inlineDataRefs(property, defs) else property
                ParamDef(name = key, required = key in required, defaultValue = Validation.schemaDefault(schema), schema = schema)
            }
        }

        /**
         * `{ $ref: "#/$defs/ActionExpression" }`, or `{ $ref: "#/$defs/Format", default: "x" }` → its body plus the keys
         * beside the $ref, so action slots and named prop types validate as inline schemas. A named type that refers to
         * itself (a tree) stays a $ref inside its own body, so inlining ends (inlineDataRefs).
         */
        private fun inlineDataRefs(node: Any?, defs: Map<String, Any?>, inlining: Set<String> = emptySet()): Any? = when (node) {
            is Map<*, *> -> {
                val ref = node["\$ref"]
                if (ref is String) {
                    if (!defs.containsKey(ref) || ref in inlining) {
                        node
                    } else {
                        val body = inlineDataRefs(defs[ref], defs, inlining + ref)
                        LinkedHashMap<String, Any?>().apply {
                            (body as? Map<*, *>)?.forEach { (key, value) -> put(key.toString(), value) }
                            for ((key, value) in node) if (key != "\$ref") put(key.toString(), value)
                        }
                    }
                } else {
                    var changed = false
                    val copy = LinkedHashMap<String, Any?>()
                    for ((key, value) in node) {
                        val next = inlineDataRefs(value, defs, inlining)
                        if (next !== value) changed = true
                        copy[key.toString()] = next
                    }
                    if (changed) copy else node
                }
            }
            is List<*> -> {
                val copy = node.map { inlineDataRefs(it, defs, inlining) }
                if (copy.indices.any { copy[it] !== node[it] }) copy else node
            }
            else -> node
        }
    }
}
