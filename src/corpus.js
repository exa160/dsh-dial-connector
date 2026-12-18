/**
 * The dial's session corpus: the live half from memory, the cold half from a
 * refreshed snapshot.
 *
 * The dial shows a *ranked* list. Ranking needs the header of every visible
 * session; titles, pressure and status need one session at a time.
 *
 * The Host keeps the live half of the corpus in memory (`ctx.sessions`), and
 * the cold half in the persistence root. Its only listing face for the cold
 * half is `sessionQuery.listSessions()`, which walks that root — one `stat`
 * per stored session, every call — before merging the live sessions on top.
 * A list rebuild triggered by an agent event therefore used to turn the desk
 * companion into a session-root scanner: at one rebuild per second, a corpus
 * of a few hundred sessions costs a few hundred syscalls per second, all of
 * them for rows nobody looks at.
 *
 * This module keeps the cold half as a snapshot instead:
 * - the live half is read from memory on every rebuild (free);
 * - the cold half is refreshed at most once per `corpusTtlMs`, and only when
 *   a caller actually needs cold rows;
 * - a session leaving the live set marks the snapshot stale, so the next
 *   rebuild picks it up instead of waiting out the TTL.
 *
 * The result: an event-driven list rebuild touches no file at all, and the
 * persistence root is walked at most once per TTL — the same "read on demand,
 * rank first, fetch the top" shape the Host's own session list uses.
 */

/**
 * Create the corpus service.
 * @param services - `{ sessionQuery, sessions }` host services.
 * @param config - resolved plugin config (the corpus TTL).
 * @param logger - plugin logger.
 * @returns the corpus API.
 */
export function createCorpus(services, config, logger) {
  const { sessionQuery, sessions } = services

  /** The cold snapshot: the persisted records of the last scan. */
  let records = []
  /** The moment the last scan completed; 0 when there is no snapshot yet. */
  let at = 0
  /** Whether the snapshot must be refreshed on the next read. */
  let stale = true
  /** The scan in flight, so concurrent rebuilds share one walk of the root. */
  let inflight = null
  /** The scan generation: a snapshot older than the current one is dropped. */
  let generation = 0
  /** Consecutive scan failures, for the warning message. */
  let failures = 0

  /**
   * The live half of the corpus, read from the Host's session store.
   *
   * The store holds only the sessions of this process; it is a plain map, so
   * reading it costs nothing and needs no persistence listing.
   * @returns one record per live session.
   */
  function liveRecords() {
    const list = typeof sessions?.list === 'function' ? sessions.list() : []
    const live = []
    for (const session of list) {
      if (session?.header === undefined) continue
      live.push({ header: session.header, live: true, persisted: false })
    }
    return live
  }

  /**
   * Walk the persistence root once and keep the cold half of the result.
   *
   * The Host's listing merges the live sessions into the persisted ones, so
   * the cold half is exactly the records it reports as not live. A failed
   * scan keeps the previous records — a scan failure must not empty the
   * dial's history — but still advances the timestamp, so the next attempt
   * waits a whole TTL instead of retrying on every request.
   *
   * A scan that started before an invalidation is dropped: its result
   * predates the fact that made the snapshot stale.
   * @param mine - the generation this scan belongs to.
   */
  async function scan(mine) {
    try {
      const listed = await sessionQuery.listSessions()
      const cold = []
      for (const record of listed) {
        if (record?.live === true) continue
        if (record?.header === undefined) continue
        cold.push({ header: record.header, live: false, persisted: true })
      }
      if (mine !== generation) return
      records = cold
      at = Date.now()
      stale = false
      failures = 0
    } catch (error) {
      // A scan superseded by an invalidation or a disposal says nothing about
      // the current snapshot: drop it and let the next read walk the root
      // again instead of committing a result that predates the fact.
      if (mine !== generation) return
      failures += 1
      at = Date.now()
      // Pace the next attempt like a completed scan. The stale-but-serviceable
      // records stay on screen for one TTL; retrying on every rebuild while the
      // persistence root is unhealthy would scan it at the dial's frame rate,
      // which is exactly the cost this module exists to remove.
      stale = false
      logger.warn('dial-connector: session corpus scan failed (%d in a row): %s', failures, error?.message ?? error)
    }
  }

  /**
   * The cold half of the corpus, refreshed when the snapshot went stale.
   * @returns the cold records.
   */
  async function coldRecords() {
    const fresh = !stale && at !== 0 && Date.now() - at < config.corpusTtlMs
    if (fresh) return records
    const pending = inflight
    if (pending !== null) {
      // Another rebuild is already walking the root; share its result.
      await pending
      return records
    }
    generation += 1
    const run = scan(generation)
    inflight = run
    try {
      await run
    } finally {
      if (inflight === run) inflight = null
    }
    return records
  }

  return {
    liveRecords,

    coldRecords,

    /**
     * Mark the cold snapshot stale, so the next read walks the root again.
     *
     * The plugin calls this when a session leaves the live set: the session
     * may have become a cold one, and the dial's list should show it without
     * waiting out the TTL. The generation bump also drops a walk that is
     * already in flight, so it cannot commit a snapshot that predates the
     * fact which made the snapshot stale.
     */
    invalidate() {
      stale = true
      // Advance the generation so a scan that is already walking the root is
      // dropped instead of committing a snapshot that predates this fact.
      generation += 1
    },

    /**
     * Drop the snapshot; the next read walks the root again.
     */
    dispose() {
      records = []
      at = 0
      stale = true
      generation += 1
      failures = 0
    },
  }
}
