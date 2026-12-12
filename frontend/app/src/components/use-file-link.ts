import { useCallback, useRef, useState } from "react"
import { followLink, type FileTarget, type LinkError } from "@/lib/api/project-files"

/**
 * Follow a file link and keep its error. `openCurrent` repeats the last request at the
 * current state, with the same form, so a zip stays a zip and a log stays a log.
 */
export function useFileLink(projectId: string) {
  const [error, setError] = useState<LinkError | null>(null)
  const last = useRef<{ path: string; target: FileTarget } | null>(null)

  const open = useCallback(
    async (path: string, target: FileTarget) => {
      last.current = { path, target }
      setError(null)
      setError(await followLink(projectId, path, target))
    },
    [projectId],
  )
  const openCurrent = useCallback(() => {
    if (last.current) void open(last.current.path, { ...last.current.target, at: "" })
  }, [open])

  return { error, open, openCurrent }
}
