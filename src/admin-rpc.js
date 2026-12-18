/**
 * Owner-side operations of the dial console, exposed to the Web client over
 * one Connection RPC channel.
 *
 * The console is the plugin's only management surface: the Settings section
 * that the client half registers calls these endpoints. Every call is answered
 * for an owner Peer only, so a paired device token — which the Connection
 * admits as a `device` principal — can never reach the console.
 */

import { PROTO } from './util.js'

/** Logical RPC channel of the console. */
export const CHANNEL = '/dial'

/**
 * One failed call, in the shape the Connection expects.
 * @param code - machine-readable reason.
 * @param message - human-readable reason.
 * @returns the failure result.
 */
function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * Register the console's RPC channel on the Host connection.
 * @param ctx - the plugin context.
 * @param deps - `{ pairing, registry, discovery, sse, webServer, config, logger, pluginVersion }`.
 * @returns the disposer withdrawing the channel.
 */
export function registerAdminRpc(ctx, deps) {
  const { pairing, registry, discovery, sse, webServer, config, logger, pluginVersion } = deps

  /**
   * The origin local clients reach this Host on, or null before the listener
   * is bound.
   * @returns the origin string, or null.
   */
  const webOrigin = () => {
    try {
      return webServer.getOrigin()
    } catch {
      return null
    }
  }

  /**
   * The console's complete state: pairing tickets, paired devices and the
   * dials discovered on the LAN.
   * @returns the summary projection.
   */
  const summary = () => {
    const pairedIds = new Set(registry.list().map((record) => record.deviceId))
    return {
      proto: PROTO,
      pluginVersion,
      discoveryPort: config.discoveryPort,
      webOrigin: webOrigin(),
      pending: pairing.list().filter((ticket) => ticket.state === 'pending'),
      decided: pairing.list().filter((ticket) => ticket.state !== 'pending'),
      // The owner console needs the pairing facts, never the stored token hash.
      devices: registry.list().map(({ deviceId, name, createdAt, lastSeenAt, lastSeenIp }) => ({
        deviceId, name, createdAt, lastSeenAt, lastSeenIp,
      })),
      /*
       * 发现列表按 deviceId 与已配对注册表关联：设备恢复出厂后
       * deviceId 不变（MAC 派生），它会**再次**出现在这里。若不标注，
       * 主人会看到同一台设备既在「已配对」里、又能被「邀请配对」，
       * 而点下去只会换来一次换令牌的重配对。`paired` 让控制台把
       * 它显示成「已配对（待重新配对）」，并撤掉邀请按钮。
       */
      discovered: (discovery?.list() ?? []).map((record) => ({
        ...record,
        paired: pairedIds.has(record.id),
      })),
    }
  }

  return ctx.connection.rpc.handle(CHANNEL, async (endpoint, payload, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return failure('dial/forbidden', 'the dial console is available to the Host owner only')
    }
    const body = payload !== null && typeof payload === 'object' ? payload : {}
    try {
      switch (endpoint) {
        case 'summary':
          return { ok: true, value: summary() }

        case 'approve': {
          const ticket = await pairing.approve(String(body.ticketId ?? ''))
          if (ticket === undefined) return failure('dial/not-found', 'that pairing request is no longer pending')
          return { ok: true, value: ticket }
        }

        case 'deny': {
          const ticket = await pairing.deny(String(body.ticketId ?? ''))
          if (ticket === undefined) return failure('dial/not-found', 'that pairing request is no longer pending')
          return { ok: true, value: ticket }
        }

        case 'approveByCode': {
          const ticket = await pairing.approveByCode(body.code)
          if (ticket === undefined) return failure('dial/not-found', 'no pending request shows that code')
          return { ok: true, value: ticket }
        }

        case 'revoke': {
          const deviceId = String(body.deviceId ?? '')
          if (deviceId === '') return failure('dial/invalid', 'a device id is required')
          await registry.remove(deviceId)
          // Revocation must be immediate: also tear down the device's open
          // streams instead of letting them keep receiving session frames.
          sse?.closeDevice?.(deviceId)
          logger.info('dial-connector: revoked device %s', deviceId)
          return { ok: true, value: { revoked: deviceId } }
        }

        case 'invite': {
          const ip = typeof body.ip === 'string' ? body.ip : ''
          const port = Number(body.port)
          if (ip === '' || !Number.isInteger(port) || port <= 0 || port > 65535) {
            return failure('dial/invalid', 'an address and a port are required')
          }
          if (discovery === undefined) return failure('dial/unavailable', 'discovery is disabled on this Host')
          discovery.sendInvite(ip, port)
          return { ok: true, value: { invited: true } }
        }

        default:
          return failure('dial/unknown-endpoint', `unknown console endpoint ${String(endpoint)}`)
      }
    } catch (error) {
      const message = error?.message ?? String(error)
      logger.warn('dial-connector: console call %s failed: %s', String(endpoint), message)
      if (message === 'capacity') return failure('dial/capacity', 'the paired-device quota is full')
      if (message === 'invalid') return failure('dial/invalid', 'the request is not valid')
      return failure('dial/failed', message)
    }
  })
}
