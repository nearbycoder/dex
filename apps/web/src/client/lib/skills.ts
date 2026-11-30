import { useEffect, useState } from "react"
import { useDexActions } from "~/client/lib/dex"
import type { DirectorySkill } from "~/shared/skills"

/** Generic debounced search hook (2+ characters); stale answers never replace newer ones. */
export function useDebouncedSearch<T>(query: string, run: (q: string) => Promise<T[]>, delay: number, key?: string) {
  const [state, setState] = useState<{ query: string; results: T[]; loading: boolean; error: string | null }>({
    query: "",
    results: [],
    loading: false,
    error: null
  })
  const q = query.trim()
  useEffect(() => {
    if (q.length < 2) {
      setState({ query: q, results: [], loading: false, error: null })
      return
    }
    let current = true
    setState((previous) => ({ ...previous, loading: true, error: null }))
    const timer = setTimeout(() => {
      run(q)
        .then((results) => current && setState({ query: q, results, loading: false, error: null }))
        .catch((error: unknown) => current && setState({ query: q, results: [], loading: false, error: error instanceof Error ? error.message : String(error) }))
    }, delay)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [q, delay, key])
  return state
}

/** skills.sh results for `query` (2+ characters), debounced; stale answers never replace newer ones. */
export function useSkillSearch(query: string, delay = 250) {
  const { stub } = useDexActions()
  return useDebouncedSearch<DirectorySkill>(query, (q) => stub.searchSkills(q), delay)
}
