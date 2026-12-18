/**
 * ConnectionAuthentication provider for paired dials.
 *
 * The provider accepts only its own `Authorization: Bearer dshdial-<id>.<secret>`
 * credential, verifies it against the device registry, and answers with one
 * reused per-device Peer whose principal is `{ kind: 'device', deviceId, name }`.
 * Browser cookies and launch tokens are not understood here, so both credential
 * families stay independent.
 */

import { bearerCredential, parseDeviceToken } from './util.js'

/** Header a dial uses to report its own LAN address (see `X-Dial-Client-IP`). */
const CLIENT_IP_HEADER = 'x-dial-client-ip'

/** Standard proxy header carrying the original client address chain. */
const FORWARDED_FOR_HEADER = 'x-forwarded-for'

/**
 * Fold an IPv4-mapped IPv6 address (`::ffff:192.168.1.2`) into its plain form.
 *
 * Node reports IPv4 peers that arrive over an IPv6 socket in the mapped form;
 * without folding, the console would show two spellings of one address.
 * @param value - the raw address text.
 * @returns the folded address, or '' when the input is empty.
 */
function foldMappedAddress(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text)
  return mapped === null ? text : mapped[1]
}

/**
 * Whether one address is a dotted-quad IPv4 literal.
 * @param value - the candidate address.
 * @returns true when the text is an IPv4 literal.
 */
function isIpv4Literal(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * Read one header value in a shape-independent way.
 * @param headers - the request headers (plain record or `Headers`).
 * @param name - the lower-case header name.
 * @returns the trimmed value, or undefined when the header is absent.
 */
function headerValue(headers, name) {
  if (headers === null || headers === undefined) return undefined
  let raw
  if (typeof headers.get === 'function') {
    raw = headers.get(name)
  } else if (typeof headers === 'object') {
    raw = headers[name] ?? headers[name.toUpperCase()]
  }
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  return text === '' ? undefined : text
}

/**
 * The address a request claims to come from.
 *
 * Two claims are honoured, in this order:
 *   1. `X-Forwarded-For` — the conventional reverse-proxy header; its first
 *      entry is the original client.
 *   2. `X-Dial-Client-IP` — a dial reporting its own LAN address.
 *
 * Both are **client-claimed**: they decide what the console *displays*, never
 * what the Host *allows*. Admission and rate limiting use the server-observed
 * peer address instead.
 *
 * @param req - the incoming request.
 * @returns the claimed address, or '' when the request claims none.
 */
function claimedAddressOf(req) {
  const headers = req?.headers
  const forwarded = headerValue(headers, FORWARDED_FOR_HEADER)
  if (forwarded !== undefined) {
    const first = foldMappedAddress(forwarded.split(',')[0])
    if (isIpv4Literal(first)) return first
  }
  const self = foldMappedAddress(headerValue(headers, CLIENT_IP_HEADER))
  return isIpv4Literal(self) ? self : ''
}

/**
 * Create the device credential verifier.
 * @param connection - the Host connection handle (`ctx.connection`).
 * @param registry - the loaded device registry.
 * @param logger - plugin logger.
 * @returns `{ provider, requestIp, dispose }`.
 */
export function createDeviceAuth(connection, registry, logger) {
  /** deviceId → live Peer; recreated when the previous one aborted. */
  const peers = new Map()

  /**
   * Return or create the Peer of one device.
   * @param record - the verified device record.
   * @returns a live PeerScope.
   */
  function peerFor(record) {
    const existing = peers.get(record.deviceId)
    if (existing !== undefined && !existing.signal.aborted) return existing
    if (existing !== undefined) peers.delete(record.deviceId)
    const peer = connection.createPeer({
      principal: { kind: 'device', deviceId: record.deviceId, name: record.name ?? '' },
      interactions: 'none',
    })
    peers.set(record.deviceId, peer)
    return peer
  }

  return {
    /**
     * The AuthenticationProvider handed to `ctx.connection.authentication.register`.
     */
    provider: {
      /**
       * Verify one request using the device registry.
       * @param request - current request headers and cancellation facts.
       * @returns the device Peer, or undefined to try the next provider.
       */
      authenticate(request) {
        const credential = bearerCredential(request?.headers)
        if (credential === undefined) return undefined
        const parsed = parseDeviceToken(credential)
        if (parsed === undefined) return undefined
        const record = registry.verifySync(parsed.deviceId, credential)
        if (record === undefined) return undefined
        return peerFor(record)
      },
    },

    /**
     * The server-observed source address of one request.
     *
     * This is the address the Host can *trust*: it comes from the accepted
     * TCP connection, not from a header. Under a TCP relay in front of the
     * Host it is the relay's own address, which is why the display address is
     * resolved separately.
     *
     * @param req - the incoming request.
     * @returns the peer address, or ''.
     */
    peerAddress(req) {
      const socket = req?.socket
      return typeof socket?.remoteAddress === 'string' ? foldMappedAddress(socket.remoteAddress) : ''
    },

    /**
     * The address one request *claims* to come from.
     *
     * Used for display only (the console's device address). Never use it for
     * admission or rate limiting: it is client-supplied.
     *
     * @param req - the incoming request.
     * @returns the claimed address, or ''.
     */
    requestIp(req) {
      return claimedAddressOf(req)
    },

    /**
     * Dispose every Peer this factory created.
     * @returns settlement of all peer disposals.
     */
    dispose() {
      const pending = [...peers.values()].map((peer) => peer.dispose())
      peers.clear()
      return Promise.allSettled(pending)
    },
  }
}
