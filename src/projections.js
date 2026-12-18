/**
 * An in-memory index of the Host's session projections, pushed by
 * `ctx.sessionProjections.onChanged` and read synchronously by the list and
 * detail assembly.
 *
 * Why it exists: the list rows and the detail need `tokenUsage` /
 * `contextPressure` / `contextBreakdown`. Reading them per rebuild used to
 * mean `ctx.tokenMeter.contextPressure(session)` per selected row (a live
 * projection read) or `observeSession` per detail (a whole-log hydrate). The
 * Host already folds these projections and **pushes** every change through the
 * `sessionProjections` change feed, so this module keeps one small table of
 * the latest validated values per session and the view layer reads it for
 * free.
 *
 * The service is **optional** (`dsh-session-projection` ships in dsh-base, so
 * every base-backed profile has it, but the plugin never hard-fails on it):
 * it is looked up with `ctx.get?.('sessionProjections')`, and a missing
 * service degrades the whole feature — the table stays empty and the callers
 * fall back to `ctx.tokenMeter.contextPressure(session)` (list rows) and the
 * `observeSession` projections (detail). Nothing throws at load time.
 *
 * Shape discipline follows the Host's own consumers: every pushed value is
 * re-validated field by field (a non-negative finite integer for counters,
 * an object for each projection), and a value that does not match is dropped
 * to `undefined` rather than trusted. The table is bounded by the set of live
 * sessions the Host itself keeps; `session/disposed` drops the entry, and
 * `dispose()` empties it.
 */

/** The projection keys this index tracks. */
const TRACKED_KEYS = ['tokenUsage', 'contextPressure', 'contextBreakdown']

/**
 * One non-negative finite integer, truncated; anything else is unknown.
 * @param value - the candidate counter.
 * @returns the truncated integer, or undefined.
 */
function counter(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/**
 * Validate one `tokenUsage` projection value: all four buckets must be
 * present, or the whole value is unknown.
 * @param value - the pushed value.
 * @returns the validated usage, or undefined.
 */
function tokenUsage(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value
  const uncachedInputTokens = counter(record.uncachedInputTokens)
  const outputTokens = counter(record.outputTokens)
  const cacheReadTokens = counter(record.cacheReadTokens)
  const cacheWriteTokens = counter(record.cacheWriteTokens)
  if (uncachedInputTokens === undefined || outputTokens === undefined
    || cacheReadTokens === undefined || cacheWriteTokens === undefined) return undefined
  return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

/**
 * Validate one `contextPressure` projection value: each field is optional,
 * so a partially known pressure still answers with what it has.
 * @param value - the pushed value.
 * @returns the validated pressure (possibly empty), or undefined.
 */
function contextPressure(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value
  const pressureTokens = counter(record.pressureTokens)
  const projectedTokens = counter(record.projectedTokens)
  const contextWindow = counter(record.contextWindow)
  return {
    ...(pressureTokens === undefined ? {} : { pressureTokens }),
    ...(projectedTokens === undefined ? {} : { projectedTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  }
}

/**
 * Validate one `contextBreakdown` projection value: all three buckets must be
 * present, or the whole value is unknown.
 * @param value - the pushed value.
 * @returns the validated breakdown, or undefined.
 */
function contextBreakdown(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value
  const systemTokens = counter(record.systemTokens)
  const toolsTokens = counter(record.toolsTokens)
  const messageTokens = counter(record.messageTokens)
  if (systemTokens === undefined || toolsTokens === undefined || messageTokens === undefined) return undefined
  return { systemTokens, toolsTokens, messageTokens }
}

/**
 * Create the projection index.
 * @param ctx - plugin context; the optional service resolves via `ctx.get`.
 * @param sessions - the Host session store, used to seed the table.
 * @param logger - plugin logger.
 * @returns the projection index API.
 */
export function createProjectionIndex(ctx, sessions, logger) {
  /** sessionId → `{ tokenUsage?, contextPressure?, contextBreakdown? }`. */
  const table = new Map()
  const disposers = []

  let service
  try {
    service = ctx.get?.('sessionProjections')
  } catch (error) {
    logger.warn('dial-connector: sessionProjections lookup failed: %s', error?.message ?? error)
    service = undefined
  }
  const available = service !== undefined && service !== null
    && typeof service.onChanged === 'function'
    && typeof service.getProjections === 'function'

  if (!available) {
    logger.info('dial-connector: sessionProjections unavailable; token reads degrade to tokenMeter/observeSession')
    return {
      available: false,
      stateOf() {
        return undefined
      },
      dispose() {},
    }
  }

  /**
   * Validate one pushed value into the table entry of a session.
   * @param sessionId - the session the value belongs to.
   * @param key - the projection key.
   * @param value - the pushed value.
   */
  function applyValue(sessionId, key, value) {
    const state = table.get(sessionId) ?? {}
    if (key === 'tokenUsage') state.tokenUsage = tokenUsage(value)
    else if (key === 'contextPressure') state.contextPressure = contextPressure(value)
    else if (key === 'contextBreakdown') state.contextBreakdown = contextBreakdown(value)
    else return
    table.set(sessionId, state)
  }

  /**
   * Seed one session from a synchronous projection snapshot.
   * @param session - the live session.
   */
  function seed(session) {
    if (session === null || typeof session !== 'object' || typeof session.id !== 'string') return
    try {
      const snapshot = service.getProjections(session, TRACKED_KEYS)
      const values = snapshot?.values
      if (values === undefined || values === null) return
      for (const key of TRACKED_KEYS) applyValue(session.id, key, values[key])
    } catch (error) {
      logger.warn('dial-connector: projection seed for %s failed: %s', session.id, error?.message ?? error)
    }
  }

  // Seed every live session once, then ride the push feed. Seeding is a
  // synchronous state-cell read (the Host folds these projections live), so a
  // cold host with no projection drive simply seeds nothing.
  try {
    for (const session of typeof sessions?.list === 'function' ? sessions.list() : []) seed(session)
  } catch (error) {
    logger.warn('dial-connector: projection seed sweep failed: %s', error?.message ?? error)
  }

  disposers.push(
    service.onChanged((session, key, value) => {
      try {
        if (session === null || typeof session !== 'object' || typeof session.id !== 'string') return
        applyValue(session.id, key, value)
      } catch (error) {
        logger.warn('dial-connector: projection change for %s failed: %s', session?.id, error?.message ?? error)
      }
    }),
    ctx.on('session/created', (session) => {
      try {
        seed(session)
      } catch (error) {
        logger.warn('dial-connector: projection seed on create failed: %s', error?.message ?? error)
      }
    }),
    ctx.on('session/disposed', (session) => {
      try {
        if (session !== null && typeof session === 'object' && typeof session.id === 'string') table.delete(session.id)
      } catch (error) {
        logger.warn('dial-connector: projection dispose failed: %s', error?.message ?? error)
      }
    }),
  )

  return {
    /**
     * Whether the Host projection feed is driving this index.
     */
    available,

    /**
     * The latest validated projections of one session.
     * @param sessionId - session id.
     * @returns `{ tokenUsage?, contextPressure?, contextBreakdown? }`, or
     *   undefined when the session has no tracked projection yet.
     */
    stateOf(sessionId) {
      return table.get(sessionId)
    },

    /**
     * Drop every entry and release every subscription.
     */
    dispose() {
      for (const off of disposers.splice(0).reverse()) {
        try {
          off()
        } catch (error) {
          logger.warn('dial-connector: projection disposer failed: %s', error?.message ?? error)
        }
      }
      table.clear()
    },
  }
}