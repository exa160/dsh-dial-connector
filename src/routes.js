/**
 * Device-facing HTTP surface of the dsh-dial-connector plugin — dial protocol
 * v2.
 *
 * Every route states its admission policy explicitly, because the WebServer
 * default is `required` (a live Peer) and a route that forgets it refuses
 * credential-less callers before the handler runs.
 *
 * Dial endpoints (device Peer required, token authentication):
 * - `GET  /api/dial/v1/stream`               → SSE: hello / list / tail
 * - `GET  /api/dial/v1/sessions/<id>`        → detail (`?view=status|tail`)
 * - `POST /api/dial/v1/sessions/<id>`        → answer a pending question /
 *                                              decide a pending approval
 * - `PATCH /api/dial/v1/sessions/<id>`       → set state `{"state":"read"}`
 *
 * The session id is **one route**: the WebServer matches an exact path
 * verbatim, so a `/sessions/<id>` shape can only be a prefix route; the single
 * handler parses the id from the remainder and dispatches on `req.method`
 * (GET / POST / PATCH), answering anything else with 405 + `Allow`. The v1
 * `/hello`, `/sessions` list, `/status`, `/read`, `/answer` and `/approve`
 * endpoints are gone — the list is push-only and the three session verbs
 * merged.
 *
 * Pairing endpoints (anonymous admission; the Connection source fence still
 * applies, so the device's Host header must name the listener's address):
 * - `POST /api/dial/v1/pair`             → create pairing ticket
 * - `POST /api/dial/v1/pair/status`      → poll ticket, collect token once approved
 *
 * The owner-facing management operations live on the Connection RPC channel in
 * `admin-rpc.js`, which the Settings section of the Web GUI calls.
 */

import { errorResponse, openSse, readJsonBody, sendJson, sessionIdentifierOf } from './http-util.js'
import { SESSION_METHODS } from './util.js'

/** Path prefix of every dial-facing endpoint. */
const API_PREFIX = '/api/dial'

/**
 * The sessions prefix route carries no trailing slash: the WebServer matches a
 * prefix only when the path equals it or continues with `<prefix>/`, so a
 * trailing slash would make every request fall through to the SPA fallback.
 * It is the one route behind `/sessions/<id>`; the handler reads the id from
 * the remainder and dispatches on the method.
 */
const SESSIONS_PREFIX = `${API_PREFIX}/v1/sessions`

/**
 * Whether the admitted peer is a paired device.
 * @param peer - admitted peer, possibly undefined.
 * @returns true for device principals.
 */
function isDevicePeer(peer) {
  return peer?.principal?.kind === 'device'
}

/**
 * Register every route on the injected WebServer.
 * @param ctx - plugin context (route disposals hang on its fiber).
 * @param webServer - the Host web server service.
 * @param deps - `{ pairing, views, sse, pending, registry, discovery, auth, logger }`.
 * @returns a disposer releasing every route and stream.
 */
export function registerRoutes(ctx, webServer, deps) {
  const { pairing, views, sse, pending, registry, discovery, auth, logger } = deps
  const disposers = []

  /**
   * Register one route and record its disposer.
   * @param route - the WebRoute to register.
   */
  const add = (route) => {
    disposers.push(ctx.webServer.register(route))
  }

  /**
   * Wrap one authenticated handler with error mapping.
   * @param handler - async handler `(req, res, peer) => Promise<void>`.
   * @returns the wrapped WebRoute handler.
   */
  const guarded = (handler) => async (req, res, peer) => {
    try {
      await handler(req, res, peer)
    } catch (error) {
      logger.warn('dial-connector: %s %s failed: %s', req.method ?? 'GET', req.url ?? '', error?.message ?? error)
      const mapped = errorResponse(error)
      sendJson(res, mapped.status, mapped.body)
    }
  }

  /**
   * Keep one device's last-seen facts fresh, best effort.
   * @param peer - device peer.
   * @param req - incoming request.
   */
  const touchDevice = (peer, req) => {
    const deviceId = peer?.principal?.deviceId
    if (typeof deviceId !== 'string') return
    /*
     * 显示地址用「请求自称的地址」（X-Forwarded-For / X-Dial-Client-IP），
 * 回退到 TCP 对端：宿主的局域网入口常是裸 TCP 中继（LAN IP → 回环），
 * 只看 socket 对端的话每台设备都显示 127.0.0.1。
     */
    const ip = auth.requestIp(req) || auth.peerAddress(req)
    void registry.touch(deviceId, { ip }).catch(() => {})
  }

  /**
   * Send one 405 that names the methods the session route does admit.
   * @param res - server response.
   */
  const methodNotAllowed = (res) => {
    const body = Buffer.from(JSON.stringify({ error: 'method-not-allowed' }), 'utf8')
    res.writeHead(405, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      allow: SESSION_METHODS,
      'content-length': body.length,
    })
    res.end(body)
  }

  /**
   * The address one dial is really at.
   *
   * Preference order:
   *   1. **the address the Host observed on the UDP channel** — the dial
   *      broadcasts `announce` before it posts `/pair`, and UDP is not
   *      relayed, so `discovery` holds the dial's real LAN address. It is
   *      also *server-observed*, so it stays safe to key rate limiting on.
   *   2. the address the request claims (`X-Forwarded-For` /
   *      `X-Dial-Client-IP`) — display only, never for admission.
   *   3. the TCP peer address — the Host's own view of the connection.
   *
   * @param deviceId - the dialing device id.
   * @param req - the incoming request.
   * @returns the resolved address, or '' when nothing is known.
   */
  const resolveDeviceAddress = (deviceId, req) => {
    if (deviceId !== '') {
      const observed = (discovery?.list() ?? []).find((record) => record.id === deviceId)
      if (observed !== undefined && observed.ip !== '') return observed.ip
    }
    return auth.requestIp(req) || auth.peerAddress(req)
  }

  /**
   * Map one device-reply outcome onto a dial response.
   * @param result - the pending service result.
   * @returns `{ status, body }`.
   */
  const replyResponse = (result) => {
    switch (result) {
      case 'answered':
        return { status: 200, body: { ok: true } }
      case 'not-found':
        return { status: 404, body: { error: 'not-found' } }
      case 'invalid':
        return { status: 400, body: { error: 'invalid' } }
      case 'closed':
        return { status: 409, body: { error: 'already-answered' } }
      case 'unavailable':
        return { status: 503, body: { error: 'unavailable' } }
      default:
        return { status: 500, body: { error: 'internal' } }
    }
  }

  // ---- dial endpoints -------------------------------------------------

  add({
    kind: 'prefix',
    path: SESSIONS_PREFIX,
    auth: 'required',
    handler: guarded(async (req, res, peer) => {
      if (!isDevicePeer(peer)) return sendJson(res, peer === undefined ? 401 : 403, { error: 'forbidden' })
      touchDevice(peer, req)
      const url = new URL(req.url ?? '/', 'http://dial.local')
      // The remainder after the prefix: `/sessions/<id>` gives `/<id>`; the
      // bare prefix gives '' (the list is push-only now, so it is not found);
      // a trailing sub-path (`/sessions/<id>/answer`) is a removed v1 action.
      const rest = url.pathname.slice(SESSIONS_PREFIX.length)
      if (rest === '') return sendJson(res, 404, { error: 'not-found' })
      const slash = rest.indexOf('/', 1)
      const sessionId = sessionIdentifierOf(slash === -1 ? rest.slice(1) : rest.slice(1, slash))
      if (sessionId === undefined) return sendJson(res, 400, { error: 'invalid' })
      if (slash !== -1) return sendJson(res, 404, { error: 'not-found' })

      if (req.method === 'GET') {
        if (url.searchParams.get('view') === 'tail') {
          const tail = await views.tail(sessionId)
          if (tail === undefined) return sendJson(res, 404, { error: 'not-found' })
          return sendJson(res, 200, tail)
        }
        const detail = await views.detail(sessionId)
        if (detail === undefined) return sendJson(res, 404, { error: 'not-found' })
        return sendJson(res, 200, detail)
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body?.key !== 'string' || body.key === '') return sendJson(res, 400, { error: 'invalid' })
        // The answer settles through the gateway's async $events/result
        // envelope, so the reply is awaited before the status is mapped.
        const mapped = replyResponse(await pending.reply(sessionId, body?.kind, body.key, body))
        // The dial reads 发送失败/已被别处回答 off this status; say who acted.
        logger.info('dial-connector: reply %s kind=%s -> %d', sessionId, String(body?.kind), mapped.status)
        return sendJson(res, mapped.status, mapped.body)
      }

      if (req.method === 'PATCH') {
        const body = await readJsonBody(req)
        if (body?.state !== 'read') return sendJson(res, 400, { error: 'invalid' })
        const result = await views.markRead(sessionId)
        if (result === 'marked') {
          // The write is global (it clears the Web GUI's dot too), so say who
          // did it, and refresh the pushed list so the unread dot clears.
          logger.info('dial-connector: device marked %s read', sessionId)
          sse.requestList()
          return sendJson(res, 200, { ok: true })
        }
        if (result === 'not-found') return sendJson(res, 404, { error: 'not-found' })
        if (result === 'unavailable') return sendJson(res, 503, { error: 'unavailable' })
        return sendJson(res, 500, { error: 'internal' })
      }

      return methodNotAllowed(res)
    }),
  })

  add({
    kind: 'exact',
    path: `${API_PREFIX}/v1/stream`,
    auth: 'required',
    handler: guarded(async (req, res, peer) => {
      if (!isDevicePeer(peer)) return sendJson(res, peer === undefined ? 401 : 403, { error: 'forbidden' })
      touchDevice(peer, req)
      // Each open stream owns a heartbeat timer; cap them so a leaked device
      // token cannot exhaust the Host's connections and memory.
      if (!sse.hasCapacity()) return sendJson(res, 507, { error: 'capacity' })
      const frames = openSse(res)
      const heartbeat = ctx.interval(() => {
        try {
          frames.heartbeat()
        } catch (error) {
          logger.warn('dial-connector: sse heartbeat failed: %s', error?.message ?? error)
        }
      }, 15000)
      let closing = false
      const close = () => {
        if (closing) return
        closing = true
        heartbeat()
        sse.removeClient(frames)
        frames.close()
      }
      req.on('close', close)
      res.on('close', close)
      await sse.addClient(frames, peer?.principal?.deviceId)
    }),
  })

  // ---- pairing endpoints ----------------------------------------------

  add({
    kind: 'exact',
    path: `${API_PREFIX}/v1/pair`,
    auth: 'anonymous',
    handler: guarded(async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
      const body = await readJsonBody(req)
      const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : ''
      const ip = resolveDeviceAddress(deviceId, req)
      const { ticket } = await pairing.create({
        deviceId: body?.deviceId,
        name: body?.name,
        code: body?.code,
        secret: body?.secret,
        ip,
      })
      sendJson(res, 200, { state: ticket.state, ticketId: ticket.id, expiresAt: ticket.expiresAt })
    }),
  })

  add({
    kind: 'exact',
    path: `${API_PREFIX}/v1/pair/status`,
    auth: 'anonymous',
    handler: guarded(async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
      const body = await readJsonBody(req)
      sendJson(res, 200, pairing.status({
        deviceId: body?.deviceId,
        ticketId: body?.ticketId,
        secret: body?.secret,
      }))
    }),
  })

  return {
    /**
     * Release every route registration.
     */
    dispose() {
      for (const off of disposers.splice(0).reverse()) off()
    },
  }
}
