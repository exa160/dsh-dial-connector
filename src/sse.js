/**
 * Live event fan-out to connected dials over SSE — dial protocol v2.
 *
 * Exactly three frames travel the stream:
 * - `hello` — sent right after the stream opens; carries the protocol version,
 *   the capability set and the **first full list**. A reconnect re-aligns on
 *   this frame alone, so there is no `Last-Event-ID` and no cursor back-fill.
 * - `list` — `{normal, unread, generatedAt}`, a full replacement of the two
 *   session groups, coalesced per `listFrameIntervalMs` so a bursty agent loop
 *   cannot flood the device.
 * - `tail` — `{id, text}`, the streaming tail of one assistant reply,
 *   throttled per `liveTailIntervalMs`.
 *
 * The v1 `status` / `pending` / `message` / `agent-error` frames are gone:
 * those facts now ride as fields of the `list` rows. So are the status-change
 * ring and the `statusCursor` — with no `GET /status` there is nothing to
 * diff against.
 *
 * Every delay runs on the Host's `std:timer` service, which owns the timer on the
 * plugin's own fiber: an unloaded plugin has no pending callback left, and
 * every callback guards itself so a throw cannot end the Host process.
 */

import { DIAL_CAPS, PROTO } from './util.js'

/**
 * Create the SSE hub.
 * @param ctx - plugin context for events and cleanup.
 * @param views - the dial view service.
 * @param pending - the pending human-interaction service.
 * @param config - resolved plugin config.
 * @param logger - plugin logger.
 * @returns the hub API.
 */
export function createSseHub(ctx, views, pending, config, logger) {
  /** Connected dial streams: Set of frame helpers. */
  const clients = new Set()
  /** Connected dial stream → the device id it authenticated as, for revocation. */
  const clientDevices = new Map()
  /** sessionId → per-agent tail buffer. */
  const tails = new Map()
  const TAIL_KEEP_CHARS = 4000
  /** Maximum concurrent dial streams; each holds a heartbeat timer. */
  const MAX_STREAMS = 8
  /** Whether a list frame is already scheduled. */
  let listPending = false
  /** Agents whose tail frame is already scheduled. */
  const tailPending = new Set()

  /**
   * Broadcast one frame to every connected dial. A single dead stream must not
   * take the others down, so each send is guarded on its own.
   * @param event - SSE event name.
   * @param data - JSON payload.
   */
  function broadcast(event, data) {
    for (const client of [...clients]) {
      try {
        client.send(event, data)
      } catch (error) {
        logger.warn('dial-connector: sse send failed: %s', error?.message ?? error)
      }
    }
  }

  /**
   * Rebuild the two session groups and broadcast the `list` frame. The list is
   * only built while at least one device is connected.
   */
  async function publishList() {
    if (clients.size === 0) return
    try {
      const list = await views.list()
      broadcast('list', { normal: list.normal, unread: list.unread, generatedAt: list.generatedAt })
    } catch (error) {
      logger.warn('dial-connector: sse list rebuild failed: %s', error?.message ?? error)
    }
  }

  /**
   * Schedule one list frame, coalescing bursts: a frame already scheduled for
   * the next window absorbs this request instead of adding another timer.
   */
  function scheduleList() {
    if (listPending) return
    listPending = true
    ctx.timeout(() => {
      try {
        listPending = false
        void publishList()
      } catch (error) {
        listPending = false
        logger.warn('dial-connector: sse list timer failed: %s', error?.message ?? error)
      }
    }, config.listFrameIntervalMs)
  }

  /**
   * Record one stream chunk into the per-agent tail and emit a throttled frame.
   * @param agent - the streaming agent.
   * @param text - the text delta.
   */
  function pushTail(agent, text) {
    const buffer = tails.get(agent.id) ?? { text: '' }
    buffer.text = (buffer.text + text).slice(-TAIL_KEEP_CHARS)
    tails.set(agent.id, buffer)
    broadcastTail(agent.id)
  }

  /**
   * Emit one throttled tail frame for one session. The frame carries the
   * accumulated text of the reply currently being typed (bounded by
   * `TAIL_KEEP_CHARS`), so the device can render it directly.
   * @param sessionId - agent/session id.
   */
  function broadcastTail(sessionId) {
    if (tailPending.has(sessionId)) return
    tailPending.add(sessionId)
    ctx.timeout(() => {
      try {
        tailPending.delete(sessionId)
        const buffer = tails.get(sessionId)
        if (buffer !== undefined) broadcast('tail', { id: sessionId, text: buffer.text })
      } catch (error) {
        tailPending.delete(sessionId)
        logger.warn('dial-connector: sse tail timer failed: %s', error?.message ?? error)
      }
    }, config.liveTailIntervalMs)
  }

  const disposers = [
    // An agent status change moves a row's `status` / `queued`, so the list is
    // rebuilt (coalesced) rather than patched.
    ctx.on('agent/status', () => scheduleList()),
    ctx.on('agent/inbox/inserted', () => scheduleList()),
    ctx.on('agent/inbox/claimed', () => scheduleList()),
    ctx.on('agent/inbox/discarded', () => scheduleList()),
    ctx.on('agent/assistant-stream', (payload) => {
      const { agent, frame } = payload
      if (frame.type === 'start') tails.set(agent.id, { text: '' })
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && typeof frame.chunk.text === 'string') {
        pushTail(agent, frame.chunk.text)
      }
    }),
    ctx.on('agent/error', () => scheduleList()),
    ctx.on('session/event', () => scheduleList()),
    ctx.on('session/created', () => scheduleList()),
    // A new agent and a disposed agent both change the derived status of
    // their session without an `agent/status` transition: disposal removes
    // the agent from the registry, which turns the session `cold`.
    ctx.on('agent/created', () => scheduleList()),
    ctx.on('agent/disposed', (payload) => {
      // The tail buffer of a disposed agent is dead weight; keeping it would
      // also prepend stale text to a later tail of the same session id.
      tails.delete(payload?.agent?.id)
      scheduleList()
    }),
    // A session can leave the live set without an agent disposal (cold
    // close); its tail buffer is dead weight from that moment too.
    ctx.on('session/disposed', (session) => {
      tails.delete(session?.id)
      scheduleList()
    }),
  ]

  // A pending interaction changes a row's `pendingKind` and the derived status
  // of a running session, so the list is rebuilt. The v2 list carries no
  // separate `pending` frame.
  const offPending = pending.subscribe(() => scheduleList())

  return {
    /**
     * Add one connected dial stream and send its hello frame — the protocol
     * version, the capability set and the first full list, which is what a
     * reconnect aligns on.
     * @param client - frame helpers from `openSse`.
     * @param deviceId - the authenticated device, so a revoke can close it.
     */
    async addClient(client, deviceId) {
      clients.add(client)
      if (typeof deviceId === 'string') clientDevices.set(client, deviceId)
      try {
        const list = await views.list()
        client.send('hello', { proto: PROTO, caps: DIAL_CAPS, time: Date.now(), list: { normal: list.normal, unread: list.unread } })
      } catch (error) {
        logger.warn('dial-connector: sse hello failed: %s', error?.message ?? error)
        client.send('hello', { proto: PROTO, caps: DIAL_CAPS, time: Date.now(), list: { normal: [], unread: [] } })
      }
    },

    /**
     * Remove one disconnected dial stream.
     * @param client - the frame helpers previously added.
     */
    removeClient(client) {
      clients.delete(client)
      clientDevices.delete(client)
    },

    /**
     * Close every open stream of one device, so revoking its token takes
     * effect immediately instead of waiting for the device to disconnect.
     * @param deviceId - the revoked device.
     * @returns the number of streams closed.
     */
    closeDevice(deviceId) {
      let closed = 0
      for (const [client, id] of clientDevices) {
        if (id !== deviceId) continue
        clients.delete(client)
        clientDevices.delete(client)
        try {
          client.close()
        } catch (error) {
          logger.warn('dial-connector: sse close for %s failed: %s', deviceId, error?.message ?? error)
        }
        closed += 1
      }
      return closed
    },

    /**
     * Whether one more dial stream fits under the concurrent-stream cap.
     * @returns true when a new stream may be admitted.
     */
    hasCapacity() {
      return clients.size < MAX_STREAMS
    },

    /**
     * Ask for the next `list` frame without waiting for a session event — used
     * after a device marks a session read, so the pushed list reflects the
     * cleared unread dot without waiting for the next unrelated change.
     */
    requestList() {
      scheduleList()
    },

    /**
     * Drop every listener, timers and tail buffers, and close the open
     * streams so a reloaded plugin leaves no hanging response behind.
     */
    dispose() {
      for (const off of disposers) off()
      offPending()
      listPending = false
      tailPending.clear()
      tails.clear()
      clientDevices.clear()
      for (const client of [...clients]) {
        try {
          client.close()
        } catch (error) {
          logger.warn('dial-connector: sse close failed: %s', error?.message ?? error)
        }
      }
      clients.clear()
    },
  }
}
