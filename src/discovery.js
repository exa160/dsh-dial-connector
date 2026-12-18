/**
 * LAN discovery over one UDP socket.
 *
 * The dial broadcasts two request frames and listens for replies; the host
 * replies unicast, so the dial learns the reachable host address from the
 * reply's source IP (the envelope `v` stays 1; `proto` names the dial
 * protocol version):
 *
 * - `{"v":1,"t":"discover","id":…,"name":…}` → reply
 *   `{"v":1,"t":"host","name":…,"port":…,"protocol":"http:","proto":2}`
 * - `{"v":1,"t":"announce","id":…,"name":…,"code":"042913"}` → recorded as a
 *   discovered pairing-mode device for the admin page (no reply)
 * - `{"v":1,"t":"leave","id":…}` → drop the record
 *
 * Discovery frames carry no secret and authenticate nothing: they exist so a
 * pre-pairing dial can find its host, and so the owner can see which pairing-mode
 * dials are on the LAN. All authenticated traffic still requires the device token.
 */

import { createSocket } from 'node:dgram'
import { hostname } from 'node:os'

import { PROTO } from './util.js'

/** Protocol version stamped on every discovery frame. */
const DISCOVERY_PROTO = 1
/** Maximum discovered-device records retained. */
const MAX_DISCOVERED = 16
/** Milliseconds a discovered record stays listed without a refresh. */
const DISCOVERED_TTL_MS = 10 * 60 * 1000
/** Maximum UDP payload accepted, in bytes. */
const MAX_FRAME_BYTES = 512

/**
 * Create the discovery socket.
 * @param ctx - plugin context for logging and cleanup.
 * @param config - resolved plugin config.
 * @param logger - plugin logger.
 * @returns the discovery API, or undefined when discoveryPort is 0.
 */
export function createDiscovery(ctx, config, logger) {
  if (config.discoveryPort === 0) return undefined

  /** ip → { id, name, code, ip, port, lastSeen }. */
  const discovered = new Map()
  /** Host facts filled in by the routes module once the listener is known. */
  let hostFacts = { port: null, protocol: 'http:', name: hostname() }

  const socket = createSocket({ type: 'udp4', reuseAddr: true })

  socket.on('error', (error) => {
    // A transient ICMP/unreachable error must not kill the socket; binding
    // failures surface through the bind callback below and fail loud there.
    logger.warn('dial-connector: discovery socket error: %s', error?.message ?? error)
  })

  socket.on('message', (buffer, rinfo) => {
    if (buffer.length > MAX_FRAME_BYTES) return
    let frame
    try {
      frame = JSON.parse(buffer.toString('utf8'))
    } catch {
      return
    }
    if (typeof frame !== 'object' || frame === null || frame.v !== DISCOVERY_PROTO) return
    const id = typeof frame.id === 'string' ? frame.id.slice(0, 64) : ''
    const name = typeof frame.name === 'string' ? frame.name.slice(0, 64) : ''

    if (frame.t === 'discover') {
      const reply = Buffer.from(JSON.stringify({
        v: DISCOVERY_PROTO,
        t: 'host',
        name: hostFacts.name,
        port: hostFacts.port,
        protocol: hostFacts.protocol,
        proto: PROTO,
      }), 'utf8')
      socket.send(reply, rinfo.port, rinfo.address, (error) => {
        if (error !== null) logger.warn('dial-connector: discovery reply failed: %s', error.message)
      })
      return
    }
    if (frame.t === 'announce') {
      const code = typeof frame.code === 'string' ? frame.code.replace(/\D/g, '').slice(0, 6) : ''
      discovered.set(rinfo.address, {
        id,
        name,
        code,
        ip: rinfo.address,
        port: rinfo.port,
        lastSeen: Date.now(),
      })
      if (discovered.size > MAX_DISCOVERED) {
        const oldest = [...discovered.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]
        if (oldest !== undefined) discovered.delete(oldest.ip)
      }
      return
    }
    if (frame.t === 'leave') {
      discovered.delete(rinfo.address)
    }
  })

  /**
   * Bind the socket; a bind failure is a load failure.
   * @returns fulfillment once the socket listens.
   */
  const ready = new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(config.discoveryPort, () => {
      socket.setBroadcast(true)
      logger.info('dial-connector: discovery listening on udp/%d', config.discoveryPort)
      resolve()
    })
  })

  return {
    /** Promise that settles when the socket is bound (or failed to bind). */
    ready,

    /**
     * Record the host facts used in discovery replies and pairing approvals.
     * @param facts - `{ port, protocol, name }`.
     */
    setHostFacts(facts) {
      hostFacts = facts
    },

    /**
     * List discovered pairing-mode dials for the admin page.
     * @returns records newest-first, expired entries dropped.
     */
    list() {
      const now = Date.now()
      for (const [ip, record] of discovered) {
        if (now - record.lastSeen > DISCOVERED_TTL_MS) discovered.delete(ip)
      }
      return [...discovered.values()].sort((a, b) => b.lastSeen - a.lastSeen)
    },

    /**
     * Send one invite frame so a discovered dial enters pairing mode.
     * @param ip - dial address.
     * @param port - dial discovery port.
     * @returns whether the send was dispatched.
     */
    sendInvite(ip, port) {
      const frame = Buffer.from(JSON.stringify({ v: DISCOVERY_PROTO, t: 'invite' }), 'utf8')
      socket.send(frame, port, ip, (error) => {
        if (error !== null) logger.warn('dial-connector: invite send failed: %s', error.message)
      })
      return true
    },

    /**
     * Close the socket.
     * @returns fulfillment once closed.
     */
    dispose() {
      return new Promise((resolve) => socket.close(() => resolve()))
    },
  }
}
