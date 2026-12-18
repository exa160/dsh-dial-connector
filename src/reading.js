/**
 * The Host's session reading records, adapted for the dial.
 *
 * DSH keeps one in-memory read position per Session in the
 * `sessionStatus` service (`@deepseek-ai/dsh-client-ui-session-status`):
 * `{ completedTurn, failed, readTurn, manualUnread }`. The Web GUI reads it to
 * draw the unread dot, and the dial shows the same thing — one global read
 * position shared by every client, not one per device.
 *
 * That service is **not** part of the base profile: only the Web bundle mounts
 * it (`dsh-web-app/cordis.patch.yml`), so a headless or SDK profile has no
 * reading state at all. The dial therefore treats the whole feature as
 * optional: `ctx.get('sessionStatus')` resolves to `undefined` there, and
 * every field degrades to `null` instead of failing.
 *
 * The service exposes only `mark()` and `follow()`. `follow()` is the
 * documented read path, but it is an async generator over a live stream and
 * its baseline is filtered through `remoteAccess.allows()`, whose behaviour for
 * a host-side caller is not part of the contract. The records map is a plain
 * field on the instance, so this module reads it **defensively** instead:
 * every read checks the shape and downgrades to `null` when it does not match.
 * The plugin's `engines.dsh` range pins the version this shape belongs to.
 */

/** The record shape the Host keeps for one Session. */
const RECORD_FIELDS = ['completedTurn', 'failed', 'readTurn', 'manualUnread']

/**
 * Whether one value is a reading record this module understands.
 * @param value - the candidate record.
 * @returns true when every field has the expected type.
 */
function isRecordShape(value) {
  if (value === null || typeof value !== 'object') return false
  return Number.isInteger(value.completedTurn) && value.completedTurn >= 0
    && Number.isInteger(value.readTurn) && value.readTurn >= 0
    && typeof value.failed === 'boolean'
    && typeof value.manualUnread === 'boolean'
}

/**
 * Create the reading adapter.
 * @param ctx - plugin context; `ctx.get` resolves the optional Host service.
 * @param logger - plugin logger.
 * @returns the reading API.
 */
export function createReading(ctx, logger) {
  /**
   * The Host's reading service, or undefined where the profile has none.
   * @returns the service, or undefined.
   */
  function service() {
    try {
      return ctx.get?.('sessionStatus')
    } catch (error) {
      logger.warn('dial-connector: sessionStatus lookup failed: %s', error?.message ?? error)
      return undefined
    }
  }

  /**
   * The Host's record map, or undefined when the service is absent or its
   * internals do not match the shape this plugin was written against.
   * @returns the map, or undefined.
   */
  function records() {
    const host = service()
    if (host === undefined || host === null) return undefined
    const map = host.records
    if (!(map instanceof Map)) {
      logger.warn('dial-connector: sessionStatus exposes no readable record map; unread degrades to null')
      return undefined
    }
    return map
  }

  /**
   * The reading state of one session.
   *
   * The Host's own formula also excludes "the session currently on screen",
   * because the GUI does not want to blink at the session it is showing. The
   * dial has no such session, so that clause is dropped: for a device the
   * read position is simply "what the human has acknowledged".
   * @param sessionId - session id.
   * @returns `{ unread, unreadFailed }`, or null when the state is unavailable.
   */
  function stateOf(sessionId) {
    const map = records()
    if (map === undefined) return null
    const record = map.get(sessionId)
    // No record means the Host has not observed a turn ending in this
    // session, so the human has seen nothing pending: it reads as read.
    if (record === undefined) return { unread: false, unreadFailed: false }
    if (!isRecordShape(record)) {
      logger.warn('dial-connector: sessionStatus record for %s has an unexpected shape', sessionId)
      return null
    }
    const unread = record.manualUnread || record.completedTurn > record.readTurn
    return { unread, unreadFailed: unread && record.failed }
  }

  /**
   * The turn the Host last observed ending in one session, or zero.
   * @param sessionId - session id.
   * @returns the completed turn number, or zero when unknown.
   */
  function completedTurnOf(sessionId) {
    const map = records()
    if (map === undefined) return 0
    const record = map.get(sessionId)
    if (record === undefined || !isRecordShape(record)) return 0
    return record.completedTurn
  }

  return {
    /**
     * Whether the Host exposes reading state in this profile at all.
     * @returns true when the service and its record map are readable.
     */
    available() {
      return records() !== undefined
    },

    /**
     * The reading state of one session.
     * @param sessionId - session id.
     * @returns `{ unread, unreadFailed }`, or null when unavailable.
     */
    stateOf,

    /**
     * Mark one session read, advancing the global read position.
     *
     * The write is global: a device that marks a session read also clears the
     * Web GUI's unread dot for it, and vice versa. That is the Host's own
     * single read position, and the owner asked for exactly that.
     * @param sessionId - session id.
     * @returns `'marked'`, `'not-found'`, `'unavailable'` or `'unknown'`.
     */
    async markRead(sessionId) {
      const host = service()
      if (host === undefined || host === null) return 'unavailable'
      if (typeof host.mark !== 'function') return 'unavailable'
      const throughTurn = completedTurnOf(sessionId)
      try {
        await host.mark(sessionId, { type: 'read', throughTurn })
        return 'marked'
      } catch (error) {
        const code = error?.code ?? error?.details?.code
        if (code === 'session-status/not-found') return 'not-found'
        logger.warn('dial-connector: marking %s read failed: %s', sessionId, error?.message ?? error)
        return 'unavailable'
      }
    },
  }
}
