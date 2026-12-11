/** A program's parse, as the OpenUI block keeps it: the code it's from, and the tools only its Mutation()s call. */
export interface ParsedProgram {
  readonly code: string
  readonly streaming: boolean
  readonly mutationOnly: ReadonlySet<string>
}

/**
 * Whether a generated UI's tool call may run as a Mutation (a write): only for a tool that Mutation()s alone call in
 * the parse of the code on screen. The OpenUI library runs Queries in an effect that comes before it reports the parse
 * they're from, so a parse of other code (the stream's previous chunk, or from before it ended) doesn't count, and
 * the call runs as a Query, which may only read.
 */
export const isMutationCall = (name: string, parsed: ParsedProgram | null, onScreen: { readonly code: string; readonly streaming: boolean }) =>
  parsed !== null && parsed.code === onScreen.code && parsed.streaming === onScreen.streaming && parsed.mutationOnly.has(name)
