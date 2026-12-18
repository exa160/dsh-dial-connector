/**
 * Pairing service: the dial-facing ticket lifecycle between an anonymous
 * pairing request and an approved device token.
 *
 * Flow (dial protocol v2):
 *  1. The dial in pairing mode generates `{ deviceId, secret, code }`, shows the
 *     code on screen, broadcasts discovery beacons, and POSTs them to /pair.
 *  2. The owner sees the pending request (name, IP, code) on the admin page and
 *     approves it — by clicking the row or by typing the shown code.
 *  3. The dial polls /pair/status with its ticket identity; once approved it
 *     collects the device token once, and only stores it after the user presses
 *     the encoder button on the device.
 *
 * Repeated creation with the same `{ deviceId, secret }` returns the retained
 * ticket without extending its expiry, so a lost response can be recovered.
 */

import { TOKEN_PREFIX, normalizeCode, randomSecret, safeEqual, sha256Hex } from './util.js'

/**
 * Drop rate-limit windows that belong to an older minute.
 *
 * The per-IP window is only meaningful for its own minute: keeping one entry
 * per source address forever lets an anonymous `/pair` caller (or IPv6 privacy
 * rotation) grow the map without bound for the lifetime of the Host process.
 * @param windows - the `ip → { minute, count }` window map.
 * @param minute - the current minute index.
 */
export function pruneRateWindows(windows, minute) {
  for (const [ip, window] of windows) {
    if (window.minute < minute) windows.delete(ip)
  }
}

/**
 * Create the pairing service.
 * @param ctx - plugin context for timers and logging.
 * @param registry - the device registry.
 * @param config - resolved plugin config.
 * @param logger - plugin logger.
 * @returns the pairing API.
 */
export function createPairing(ctx, registry, config, logger, sse) {
  /** ticketId → ticket record. */
  const tickets = new Map()
  /** deviceId → ticketId, for idempotent recreation. */
  const byDevice = new Map()
  /** ip → { bucketStart, count } per-minute creation limiter. */
  const ipWindows = new Map()

  const purgeTimer = ctx.interval(() => purgeExpired(), Math.min(15000, Math.max(2000, config.pairingTicketTtlMs / 4)))

  /**
   * Drop expired tickets. Approved tickets stay collectible until their expiry
   * passes so a lost response can still be recovered.
   */
  function purgeExpired() {
    const now = Date.now()
    pruneRateWindows(ipWindows, Math.floor(now / 60000))
    for (const [id, ticket] of tickets) {
      if (ticket.expiresAt <= now) {
        tickets.delete(id)
        if (byDevice.get(ticket.deviceId) === id) byDevice.delete(ticket.deviceId)
      }
    }
  }

  /**
   * Count this creation against the client IP's per-minute window.
   * @param ip - client address.
   * @returns false when the IP exceeded its budget.
   */
  function admitIp(ip) {
    const key = ip === '' ? '(unknown)' : ip
    const minute = Math.floor(Date.now() / 60000)
    const window = ipWindows.get(key)
    if (window === undefined || window.minute !== minute) {
      ipWindows.set(key, { minute, count: 1 })
      return true
    }
    window.count += 1
    return window.count <= config.pairCreatePerMinute
  }

  /**
   * Admin view of one ticket: everything the owner may see, never the secret.
   * @param ticket - stored ticket.
   * @returns the public projection.
   */
  function publicTicket(ticket) {
    return {
      id: ticket.id,
      deviceId: ticket.deviceId,
      name: ticket.name,
      code: ticket.code,
      ip: ticket.ip,
      createdAt: ticket.createdAt,
      expiresAt: ticket.expiresAt,
      state: ticket.state,
    }
  }

  return {
    /**
     * Create (or idempotently return) one pairing ticket.
     * @param input - `{ deviceId, name, code, secret, ip }` from the dial.
     * @returns `{ ticket, reused }`.
     * @throws `rate-limited` when the IP exceeded its budget, `capacity` when
     *   the pending pool or device quota is full, `invalid` on a malformed code.
     */
    async create(input) {
      purgeExpired()
      const deviceId = typeof input?.deviceId === 'string' ? input.deviceId : ''
      const secret = typeof input?.secret === 'string' ? input.secret : ''
      // The name is shown on the owner console and written to the Host log;
      // strip control characters so it cannot forge a log line, then cap it.
      const name = String(input?.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64)
      const ip = typeof input?.ip === 'string' ? input.ip : ''
      const code = normalizeCode(input?.code)
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(deviceId) || secret.length < 20 || code === undefined) {
        throw new Error('invalid')
      }
      if (!admitIp(ip)) throw new Error('rate-limited')

      const retainedId = byDevice.get(deviceId)
      if (retainedId !== undefined) {
        const retained = tickets.get(retainedId)
        if (retained !== undefined && safeEqual(retained.secretHash, sha256Hex(secret))) {
          return { ticket: publicTicket(retained), reused: true }
        }
      }

      /*
       * 容量按「这台设备是否已经在册」算：设备恢复出厂后 deviceId 不变
       * （MAC 派生），它来重新配对是**同一台设备**，不该占新名额，
       * 否则配额满了就连「恢复出厂后重新配对」都做不了。
       */
      if (!registry.has(deviceId) && registry.count() >= config.maxDevices) throw new Error('capacity')
      const pending = [...tickets.values()].filter((t) => t.state === 'pending')
      if (pending.length >= config.maxPendingPairs) throw new Error('capacity')

      const now = Date.now()
      const ticket = {
        id: randomSecret().slice(0, 24),
        deviceId,
        name,
        code,
        secretHash: sha256Hex(secret),
        ip,
        createdAt: now,
        expiresAt: now + config.pairingTicketTtlMs,
        state: 'pending',
        token: undefined,
      }
      tickets.set(ticket.id, ticket)
      byDevice.set(deviceId, ticket.id)
      logger.info('dial-connector: pairing requested by "%s" (%s) code %s from %s', name || deviceId, deviceId, code, ip || 'unknown')
      return { ticket: publicTicket(ticket), reused: false }
    },

    /**
     * Read one ticket's state and collect the token once approved.
     * @param input - `{ deviceId, ticketId, secret }` from the dial.
     * @returns the dial-facing state projection.
     */
    status(input) {
      purgeExpired()
      const ticket = tickets.get(String(input?.ticketId ?? ''))
      if (ticket === undefined || ticket.deviceId !== input?.deviceId) return { state: 'unknown' }
      if (!safeEqual(ticket.secretHash, sha256Hex(String(input?.secret ?? '')))) return { state: 'unknown' }
      if (ticket.state === 'denied') return { state: 'denied' }
      if (ticket.state === 'pending') return { state: 'pending', expiresAt: ticket.expiresAt }
      return {
        state: 'approved',
        token: ticket.token,
        host: ticket.host,
        expiresAt: ticket.expiresAt,
      }
    },

    /**
     * Approve one pending ticket and issue its device token.
     * @param ticketId - ticket to approve.
     * @returns the public ticket projection, or undefined when unknown.
     * @throws `capacity` when the device quota is full.
     */
    async approve(ticketId) {
      const ticket = tickets.get(ticketId)
      if (ticket === undefined) return undefined
      if (ticket.state === 'pending') {
        if (!registry.has(ticket.deviceId) && registry.count() >= config.maxDevices) throw new Error('capacity')
        /*
         * 重新配对（同一 deviceId 再次批准）＝换令牌：旧令牌立刻失效。
         * 旧 SSE 流必须**同时**断开，否则那条流会以一个已作废的令牌
         * 继续收会话帧——「撤销」路径关了流，「重新配对」路径却没关，
         * 两条路径不对称。设备恢复出厂后重新配对走的正是后者。
         */
        const replaced = registry.has(ticket.deviceId)
        const token = `${TOKEN_PREFIX}-${ticket.deviceId}.${randomSecret()}`
        await registry.add({ deviceId: ticket.deviceId, name: ticket.name, token, ip: ticket.ip })
        if (replaced) {
          const closed = sse?.closeDevice?.(ticket.deviceId) ?? 0
          logger.info('dial-connector: re-paired device %s, closed %d stale stream(s)', ticket.deviceId, closed)
        }
        ticket.state = 'approved'
        ticket.token = token
        ticket.host = this.hostFacts()
        logger.info('dial-connector: approved device "%s" (%s)', ticket.name || ticket.deviceId, ticket.deviceId)
      }
      return publicTicket(ticket)
    },

    /**
     * Deny one pending ticket. First decision wins; re-approving a denied
     * ticket is refused like the browser pairing flow.
     * @param ticketId - ticket to deny.
     * @returns the public ticket projection, or undefined when unknown.
     */
    async deny(ticketId) {
      const ticket = tickets.get(ticketId)
      if (ticket === undefined) return undefined
      if (ticket.state === 'pending') {
        ticket.state = 'denied'
        logger.info('dial-connector: denied device "%s" (%s)', ticket.name || ticket.deviceId, ticket.deviceId)
      }
      return publicTicket(ticket)
    },

    /**
     * Find and approve the pending ticket that displays one code.
     * @param code - six-digit code shown on the dial.
     * @returns the public ticket projection, or undefined when no pending ticket matches.
     */
    async approveByCode(code) {
      const normalized = normalizeCode(code)
      if (normalized === undefined) return undefined
      const ticket = [...tickets.values()].find((t) => t.state === 'pending' && t.code === normalized)
      if (ticket === undefined) return undefined
      return await this.approve(ticket.id)
    },

    /**
     * Every retained ticket for the admin page.
     * @returns public projections, newest first.
     */
    list() {
      purgeExpired()
      return [...tickets.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(publicTicket)
    },

    /**
     * Record the host facts handed to approved dials.
     * @param facts - `{ port, protocol, name }` observed from the web server.
     */
    setHostFacts(facts) {
      this._host = facts
    },

    /** @returns the current host facts. */
    hostFacts() {
      return this._host ?? { port: null, protocol: 'http:', name: '' }
    },

    /**
     * Stop the purge timer and drop the retained tickets.
     */
    dispose() {
      purgeTimer()
      tickets.clear()
      byDevice.clear()
      ipWindows.clear()
    },
  }
}
