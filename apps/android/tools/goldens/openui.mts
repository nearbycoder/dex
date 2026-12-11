// Goldens for the Kotlin OpenUI Lang port: lang-core's own parser and evaluator on fixed programs.
// Run from the repo root:  node apps/android/tools/goldens/openui.mts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import {
  createParser,
  createQueryManager,
  createStore,
  createStreamingParser,
  evaluate,
  evaluateRoot,
  markReactive,
  type EvaluationContext
} from "@openuidev/lang-core"

const SPEC_PATH = new URL("../../../web/src/shared/openui-spec.json", import.meta.url)
const spec = JSON.parse(readFileSync(SPEC_PATH, "utf8"))
const OUT = new URL("../../core/openui/src/test/resources/golden/", import.meta.url)
mkdirSync(OUT, { recursive: true })

const examples: string[] = spec.promptOptions.examples

/** Programs that exercise the corners: errors, streaming shapes, expressions, state, data, actions. */
const cases: Record<string, string> = {
  minimal: `root = Card([TextContent("Hello")])`,
  forwardRefs: `root = Card([header, body])\nheader = CardHeader("Title", "Sub")\nbody = TextContent("Body **bold**", "small")`,
  fences: "Here you go:\n```openui\nroot = Card([t])\nt = TextContent(\"x\")\n```\nDone.",
  comments: `# a comment\nroot = Card([t]) // trailing\nt = TextContent("a # not a comment", "large") # comment`,
  missingRequired: `root = Card([CardHeader("ok"), Callout("info", "Only title")])`,
  nullRequired: `root = Card([TextContent(null), TextContent("kept")])`,
  unknownComponent: `root = Card([Bogus("x"), TextContent("y")])`,
  typeMismatch: `root = Card([TextContent(42), Table("not an array")])`,
  enumMismatch: `root = Card([TextContent("x", "huge"), Buttons([Button("Go", @ToAssistant("go"), "loud")])])`,
  excessArgs: `root = Card([CardHeader("a", "b", "c", "d")])`,
  unresolved: `root = Card([header, missing])\nheader = CardHeader(title)`,
  cycle: `root = Card([a])\na = Card([b])\nb = Card([a])`,
  orphaned: `root = Card([a])\na = TextContent("a")\nb = TextContent("unused")\n$s = "x"`,
  noRoot: `header = CardHeader("x")`,
  fallbackRoot: `main = Card([TextContent("fallback")])`,
  notComponent: `root = "just a string"`,
  rootExpression: `$dark = false\nroot = $dark ? Card([TextContent("dark")]) : Card([TextContent("light")])`,
  inlineReserved: `root = Card([TextContent(Query("app_list_sessions", {}, []))])`,
  unknownFunction: `root = Card([TextContent(@Nope(1))])`,
  expressions: `$a = 4\n$b = "5"\nroot = Card([TextContent("Sum: " + ($a + 1) + " eq " + ($a == $b) + " " + (!$a) + " " + (-$a * 2 % 3) + " " + ($a >= 4 && $b != null ? "y" : "n"))])`,
  multilineTernary: `$on = true\nroot = Card([label])\nlabel = TextContent($on\n  ? "On"\n  : "Off")`,
  numbers: `root = Card([TextContent("x"), Table([Col("n", [1, -2, 3.5, 1e3, 2.5e-3, 0.1])])])`,
  strings: `root = Card([TextContent("tab\\there \\"quoted\\" \\u00e9 \\n newline"), TextContent('single \\'quote\\' \\n')])`,
  objects: `root = Card([EntityList([{ left: "A", right: "1" }, {left: 'B', right: "2", rightVariant: "number"}], "small", {left: "K", right: "V"})])`,
  state: `$tab = "b"\n$count = 0\n$items = ["x", "y"]\n$flag\nroot = Card([TextContent("Tab " + $tab), TextContent($undeclared)])`,
  bindings: `$name = "Ada"\nroot = Card([Form("f", buttons, [FormControl("Name", Input("name", "Your name", "text", {required: true, minLength: 2}, $name))])])\nbuttons = Buttons([Button("Send", @ToAssistant("Submit"))])`,
  queries: `sessions = Query("app_list_sessions", {limit: $limit, q: "x " + $q}, {rows: []}, 30)\n$limit = 5\nroot = Card([Table([Col("Title", sessions.rows.title)]), TextContent("Count " + @Count(sessions.rows))])`,
  mutations: `stop = Mutation("app_stop_vm", {key: $vm})\n$vm = "s1"\nroot = Card([Buttons([Button("Stop", Action([@Run(stop), @Set($vm, ""), @ToAssistant("Stopped it")]))]), TextContent(stop.status)])`,
  each: `$rows = [{name: "a", n: 1}, {name: "b", n: 2}]\nroot = Card([ListBlock(@Each($rows, "r", ListItem(r.name, "n=" + r.n, null, "Pick", @Set($sel, r.name))))])`,
  builtins: `xs = [3, 1, 2]\nroot = Card([TextContent("" + @Sum(xs) + @Avg(xs) + @Min(xs) + @Max(xs) + @Round(2.555, 2) + @Abs(-3) + @Floor(1.7) + @Ceil(1.2) + @First(xs) + @Last(xs))])`,
  dexFunctions: `root = Card([TextContent(@Ago(1700000000000)), TextContent(@Bytes(2048)), TextContent(@DateTime("bad", 3))])`,
  dexActions: `root = Card([Buttons([Button("Open", @OpenChat("s1")), Button("Copy", @Copy("hi")), Button("Bad", @OpenFile(5)), Button("Url", @OpenUrl("https://example.com"))])])`,
  charts: `root = Card([BarChart(["a", "b"], [Series("x", [1, 2]), Series("y", [3, 4])], "stacked"), PieChart(["p", "q"], [60, 40], "donut")])`,
  partialTail: `root = Card([t])\nt = TextContent("Hello wor`,
  halfStatement: `root = Card([header, tbl])\nheader = CardHeader("Report")\ntbl = Table([Col("A", [1, 2`,
  duplicate: `root = Card([t])\nt = TextContent("first")\nt = TextContent("second")`,
  member: `$o = {a: {b: [10, 20]}}\nroot = Card([TextContent("v" + $o.a.b[1] + $o.a.b.length + $o["a"].b[0])])`,
  // Fences (stripFences): the program in fenced blocks, else outside them.
  fenceProseStatements: "Here is the card:\nroot = Card([t])\nt = TextContent(\"outside\")\n```js\nconst x = 1\n```\nThat is all.",
  fenceProseWins: "x = 5 is my guess.\n  ```openui\nroot = Card([TextContent(\"fenced\")])\n  ```",
  fenceSeveral: "First part:\n```openui\nroot = Card([a, b])\n```\nThen the rest:\n```openui\na = TextContent(\"A\")\nb = TextContent(\"B\")\n```\nDone.",
  fenceScript: "```openui-js\nfunction helper() { return \"root = Card([])\" }\n```\n```openui\nroot = Card([TextContent(\"kept\")])\n```\n```OpenUI-JS\nignored = 1\n```",
  fenceOpenerCode: "```root = Card([t])\nt = TextContent(\"x\")\n```",
  fenceOpenerTag: "```openui root = Card([openui])\n```\n```openui = TextContent(\"named openui\")\n```\n```openui == nope\n```",
  fenceInlinePair: "```root = Card([])``` is inline code\nUse ```x``` too.\n```openui\nroot = Card([TextContent(\"real\")])\n```",
  fenceUnclosed: "Sure:\n```openui\nroot = Card([t])\nt = TextContent(\"still streaming\")",
  fenceBackticksInString: "The screen is 5\" wide.\n```openui\nroot = Card([t, c])\nt = TextContent(\"Use ``` to fence code\")\nc = CodeBlock(\"md\", \"```js\nx = 1\n```\")\n```\nAfter.",
  fenceBackticksOutside: "root = Card([c])\nc = CodeBlock(\"md\", \"a\n```\nb\")\n```js\nlet y = 2\n```",
  fenceOpenQuote: "width = 5\" is the size\n```openui\nroot = Card([TextContent(\"x\")])\n```",
  fenceCrlf: "Here:\r\n```openui\r\nroot = Card([t])\r\nt = TextContent(\"crlf\")\r\n```\r\n",
  // componentId: a statement's own call is named after it, an inline call `name.n`.
  componentIdNested: `root = Card([CardHeader("a"), TextContent("b"), Buttons([Button("x", @ToAssistant("go")), Button("y")])])`,
  componentIdRef: `root = Card([h, Buttons([Button("z")])])\nh = CardHeader("t")`,
  componentIdTernary: `$on = true\nroot = Card([$on ? TextContent("on") : TextContent("off"), TextContent("after")])`,
  componentIdEach: `$rows = [{name: "a"}, {name: "b"}]\nroot = Card([ListBlock(@Each($rows, "r", ListItem(r.name, "sub")))])`,
  componentIdState: `$panel = TextContent("from state")\n$parts = [CardHeader("h"), 1]\n$open = true\nroot = Card([$open ? TextContent("open") : TextContent("closed"), Buttons([Button("Toggle", @Set($open, !$open))])])`,
  // Shared statements materialize once: aliases get their own statementId, errors are reported once.
  aliases: `a = CardHeader("shared")\nb = a\nroot = Card([a, b, c])\nc = b`,
  rootAlias: `root = main\nmain = Card([TextContent("via alias")])`,
  sharedRefs: `bad = TextContent(42)\nroot = Card([bad, bad, wrap, TextContent("ok")])\nwrap = Buttons([Button(5), Button(5)])`,
  stateDefaults: `$base = 10\n$double = $base * 2\n$label = "n=" + @Round($double / 3, 1)\n$count = @Count([1, 2, 3])\n$fromFn = @Ago(5)\n$fromQuery = sessions.rows\n$obj = {total: $base + 1, list: [$base, @Abs(-2)], neg: -$base}\n$early = $late + 1\n$late = 5\n$missing = $base.nope\nsessions = Query("app_list_sessions", {}, {rows: []})\nroot = Card([TextContent($label)])`,
  // Queries: args materialized, deps through aliases, waitFor on other queries, cycles.
  queryWaitFor: `sessions = Query("app_list_sessions", {limit: 5}, {rows: []})\ndetail = Query("app_get_session", {id: sessions.rows[0].id}, null)\ncfg = Query("app_get_settings", {})\ndyn = Query(cfg.tool, {q: detail.title}, {rows: []})\nroot = Card([TextContent("x")])`,
  queryAliasDeps: `$q = "x"\nfilter = {q: $q, limit: $limit}\ntool = "app_list_sessions"\nsessions = Query(tool, filter, {rows: []}, refresh)\nrefresh = 60\nroot = Card([Table([Col("Title", sessions.rows.title)])])`,
  queryCycle: `a = Query("app_list_sessions", {x: b.rows}, {rows: []})\nb = Query("app_list_sessions", {y: a.rows}, {rows: []})\nc = Query("app_list_sessions", {z: c.rows})\nd = Query("app_list_sessions", {w: a.rows})\nroot = Card([TextContent("x")])`,
  queryInvalidCall: `sessions = Query("app_list_sessions", {since: @DateTime(), label: @Bytes(1024)}, {rows: []})\nstop = Mutation("app_stop_vm", {key: @Nope(1), at: @DateTime(null), ok: @Ago(5)})\nroot = Card([TextContent("x")])`,
  roundList: `xs = [1.25, [2.555, "3.5"], null]\nroot = Card([TextContent("" + @Round(xs, 1) + "|" + @Abs([-1, -2]) + "|" + @Floor([1.5, -1.5]) + "|" + @Ceil([1.2]) + "|" + @Round(0.49999999999999994) + "|" + @Round(-2.5)), Table([Col("n", @Round([1.234, 5.678], 1))])])`,
  reactiveRootExpression: `$name = "Ada"\n$show = true\nroot = $show ? Card([Form("f", Buttons([Button("Go")]), [FormControl("Name", Input("name", "Your name", "text", null, $name))])]) : Card([TextContent("hidden")])`,
  commentsInStrings: `root = Card([t, u]) # trailing\nt = TextContent("a // b # c") // tail\nu = TextContent('x # y // z', "small") # end`,
  junk: `this is not openui at all`,
  empty: ``
}

const parser = createParser(spec.schema, spec.root)
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

const parsed = Object.fromEntries(
  [...examples.map((program, index) => [`example${index + 1}`, program] as const), ...Object.entries(cases)].map(([name, program]) => [
    name,
    { program, result: plain(parser.parse(program)) }
  ])
)
writeFileSync(new URL("parse.json", OUT), JSON.stringify(parsed, null, 1) + "\n")

// Streaming: one parser per program, fed growing prefixes, then the whole text with complete = true.
const streams = Object.fromEntries(
  Object.entries(parsed).map(([name, { program }]) => {
    const stream = createStreamingParser(spec.schema, spec.root)
    const cuts = new Set<number>()
    for (let i = 1; i <= 4; i++) cuts.add(Math.round((program.length * i) / 5))
    // Statement boundaries, thinned on long programs so the golden stays small.
    const newlines = [...program.matchAll(/\n/g)].map((match) => match.index!)
    const every = Math.max(1, Math.ceil(newlines.length / 12))
    newlines.forEach((index, i) => {
      if (i % every === 0) cuts.add(index)
    })
    // Fences arriving a backtick at a time.
    for (const match of program.matchAll(/```/g)) {
      cuts.add(match.index! + 1)
      cuts.add(match.index! + 2)
    }
    const steps = [...cuts].sort((a, b) => a - b).filter((cut) => cut > 0 && cut < program.length).map((cut) => ({
      length: cut,
      result: plain(stream.set(program.slice(0, cut)))
    }))
    steps.push({ length: program.length, result: plain(stream.set(program, true)) })
    return [name, steps]
  })
)
writeFileSync(new URL("stream.json", OUT), JSON.stringify(streams) + "\n")

// Evaluation: each program's root evaluated against fixed state and query results.
const queryResults: Record<string, unknown> = {
  sessions: { rows: [{ title: "First chat", busy: true }, { title: "Second", busy: false }] },
  stop: { status: "idle" }
}
// lang-core checks reactive schemas through a WeakSet it fills from markReactive.
const reactiveMarker = {}
markReactive(reactiveMarker)
const library = {
  components: Object.fromEntries(
    Object.entries(spec.components as Record<string, { signature: string }>).map(([name, c]) => {
      // Reactive props, as the React library marks them; here from the signatures.
      const shape: Record<string, object> = {}
      for (const m of c.signature.matchAll(/(\w+)\??:\s*\$binding</g)) shape[m[1]!] = reactiveMarker
      return [name, { props: { shape } }]
    })
  )
}

const DEX_FUNCTIONS = {
  Ago: { ...spec.schema.functions.Ago, fn: ({ time }: { time: number | string }) => `ago(${time})` },
  DateTime: { ...spec.schema.functions.DateTime, fn: ({ time }: { time: number | string }) => `dt(${time})` },
  Bytes: { ...spec.schema.functions.Bytes, fn: ({ bytes }: { bytes: number }) => `${bytes} bytes` }
}

const evaluated = Object.fromEntries(
  Object.entries(parsed).map(([name, { program }]) => {
    const result = parser.parse(program)
    const store = createStore()
    store.initialize(result.stateDeclarations, {})
    const errors: string[] = []
    const ctx: EvaluationContext = {
      getState: (n) => store.get(n),
      resolveRef: (n) => queryResults[n] ?? null,
      functions: DEX_FUNCTIONS,
      actions: spec.schema.actions,
      reportError: (message) => errors.push(message)
    }
    const runtimeErrors: unknown[] = []
    let root: unknown = null
    try {
      root = plain(evaluateRoot(result, { ctx, library: library as never, store, errors: runtimeErrors as never }))
    } catch (error) {
      root = { threw: String(error) }
    }
    const queries = result.queryStatements.map((q) => ({
      statementId: q.statementId,
      tool: q.toolAST ? evaluate(q.toolAST, ctx) : null,
      args: q.argsAST ? plain(evaluate(q.argsAST, ctx)) : null,
      defaults: q.defaultsAST ? plain(evaluate(q.defaultsAST, ctx)) : null,
      refresh: q.refreshAST ? evaluate(q.refreshAST, ctx) : null
    }))
    return [name, { root, errors, runtimeErrors: plain(runtimeErrors), queries, state: plain(store.getSnapshot()) }]
  })
)
writeFileSync(new URL("evaluate.json", OUT), JSON.stringify(evaluated, null, 1) + "\n")

// The query manager's cache keys (stable stringify), for a few argument shapes.
void createQueryManager
console.log("OpenUI goldens written to", OUT.pathname)
