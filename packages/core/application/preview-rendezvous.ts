/**
 * Meeting point between a PDS repoWrite notification and the writer's preview for that write.
 *
 * The PDS tells the relay "something was written" without saying what, and the writer publishes
 * its E2EE preview right after its write succeeds, so either can arrive first. A repoWrite that
 * finds no credit waits briefly here; a preview that finds a waiter rides on that push instead of
 * sending its own. In-memory by design: one Durable Object (or one Bun process) serves a space.
 */
export class PreviewRendezvous {
  private readonly waiters = new Map<string, Array<(preview: string) => void>>()

  wait(space: string, ms: number): Promise<string | undefined> {
    if (ms <= 0) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const queue = this.waiters.get(space) ?? []
      const waiter = (preview: string) => {
        clearTimeout(timer)
        resolve(preview)
      }
      const timer = setTimeout(() => {
        this.remove(space, waiter)
        resolve(undefined)
      }, ms)
      queue.push(waiter)
      this.waiters.set(space, queue)
    })
  }

  /** Hands the preview to the oldest waiting repoWrite of this space. False if none is waiting. */
  offer(space: string, preview: string): boolean {
    const queue = this.waiters.get(space)
    const waiter = queue?.shift()
    if (queue && queue.length === 0) this.waiters.delete(space)
    if (!waiter) return false
    waiter(preview)
    return true
  }

  private remove(space: string, waiter: (preview: string) => void) {
    const queue = this.waiters.get(space)
    if (!queue) return
    const next = queue.filter((w) => w !== waiter)
    if (next.length > 0) this.waiters.set(space, next)
    else this.waiters.delete(space)
  }
}

export const sharedPreviewRendezvous = new PreviewRendezvous()
