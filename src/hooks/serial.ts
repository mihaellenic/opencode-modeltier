/** Runs a task for a session; tasks for the same session never interleave. */
export type SessionSerial = <T>(sessionID: string, task: () => Promise<T>) => Promise<T>

/**
 * Per-session FIFO. One instance must be shared by every hook that reads or writes a
 * session's binding/model (prompt hook, Task 9 retry hook) so they cannot interleave.
 * A rejected task is returned to its caller but never poisons later tasks.
 */
export function createSessionSerial(): SessionSerial {
  const tails = new Map<string, Promise<unknown>>()
  return (sessionID, task) => {
    const prev = tails.get(sessionID) ?? Promise.resolve()
    const run = prev.then(task)
    const tail = run.then(
      () => {},
      () => {},
    )
    tails.set(sessionID, tail)
    void tail.then(() => {
      if (tails.get(sessionID) === tail) tails.delete(sessionID)
    })
    return run
  }
}
