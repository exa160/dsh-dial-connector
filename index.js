/**
 * dsh-dial-connector: the dial desk companion plugin for the DeepSeek Harness.
 *
 * One LAN surface for dial devices: a paired dial hardware (M5Dial, SuperDial,
 * any other dial-protocol peer) reads the session list, one session's live
 * detail and streaming status over token-authenticated HTTP; the owner approves
 * pairing and manages devices on a self-contained admin page.
 *
 * Exports the Cordis function-plugin contract: `name`, `inject`, `Config`, `apply`.
 * The package is also the bundle that mounts this row, so the plugin and its
 * loader layer never drift apart.
 */

import { hostname } from 'node:os'

import { registerAdminRpc } from './src/admin-rpc.js'
import { createDeviceAuth } from './src/auth.js'
import { assertConfig, Config, resolveConfig } from './src/config.js'
import { createDeviceRegistry } from './src/devices.js'
import { createDiscovery } from './src/discovery.js'
import { createGatewayClient } from './src/gateway-client.js'
import { createPendingService } from './src/pending.js'
import { createProjectionIndex } from './src/projections.js'
import { createReading } from './src/reading.js'
import { createPairing } from './src/pairing.js'
import { registerRoutes } from './src/routes.js'
import { createSseHub } from './src/sse.js'
import { createViews } from './src/views.js'

/** Cordis function-plugin name; also the credential scope this plugin owns. */
export const name = 'dial-connector'

/** The plugin's own version, reported to the admin page. */
const PLUGIN_VERSION = '0.10.2'

/** The DSH version range this plugin's service surface was verified against. */
const DSH_TARGET_VERSION = '^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1'

/**
 * Host services required before anything registers. Every one ships in the
 * dsh-base bundle, so the web / headless / sdk profiles all satisfy this list.
 *
 * `std:timer` (the DSH 0.4.0-alpha.2+ service key) supplies the disposal-aware
 * timers every delay in this plugin uses: they are owned by the plugin's own
 * fiber, so an unloaded plugin leaves no pending callback behind.
 */
export const inject = [
  'webServer',
  'connection',
  'connection:authentication',
  'typertGateway',
  'credentials',
  'sessionQuery',
  'sessions',
  'agents',
  'tokenMeter',
  'std:timer',
]

/** Required configuration schema. */
export { Config }

/**
 * Validate the service surface this plugin code targets and fail loud on a
 * version drift instead of degrading silently at request time.
 * @param ctx - the plugin context.
 */
function assertServiceSurface(ctx) {
  const checks = [
    ['sessionQuery.listSessions', ctx.sessionQuery?.listSessions],
    ['sessionQuery.readTitleSnapshots', ctx.sessionQuery?.readTitleSnapshots],
    ['sessionQuery.observeSession', ctx.sessionQuery?.observeSession],
    ['sessionQuery.getListMetadata', ctx.sessionQuery?.getListMetadata],
    ['sessions.get', ctx.sessions?.get],
    ['sessions.list', ctx.sessions?.list],
    ['agents.get', ctx.agents?.get],
    ['agents.list', ctx.agents?.list],
    ['tokenMeter.contextPressure', ctx.tokenMeter?.contextPressure],
    ['connection.createPeer', ctx.connection?.createPeer],
    ['connection:authentication.register', ctx.connection?.authentication?.register],
    ['typertGateway.wireStream.open', ctx.typertGateway?.wireStream?.open],
    ['connection.createSharedFetchHandler', ctx.connection?.createSharedFetchHandler],
    ['credentials.readRecord', ctx.credentials?.readRecord],
    ['credentials.modifyRecord', ctx.credentials?.modifyRecord],
    ['credentials.deleteRecord', ctx.credentials?.deleteRecord],
    ['credentials.listRecords', ctx.credentials?.listRecords],
    ['webServer.register', ctx.webServer?.register],
  ]
  for (const [label, value] of checks) {
    if (typeof value !== 'function') {
      throw new Error(`dial-connector: required service member "${label}" is unavailable; this build targets dsh ${DSH_TARGET_VERSION}`)
    }
  }
}

/**
 * Host facts observed from the web server, refreshed lazily because the port
 * only becomes readable after the listener binds.
 * @param ctx - the plugin context.
 * @returns `{ port, protocol, name }`.
 */
function hostFactsOf(ctx) {
  let port = null
  let protocol = 'http:'
  try {
    port = ctx.webServer.port
  } catch {
    port = null
  }
  try {
    protocol = typeof ctx.webServer.protocol === 'string' ? ctx.webServer.protocol : 'http:'
  } catch {
    protocol = 'http:'
  }
  return { port, protocol, name: hostname() }
}

/**
 * Plugin entry.
 * @param ctx - the plugin context.
 * @param config - validated configuration.
 */
export async function apply(ctx, config) {
  assertConfig(config)
  assertServiceSurface(ctx)
  const resolved = resolveConfig(config)
  const logger = ctx.logger('dial-connector')

  const registry = createDeviceRegistry(ctx, ctx.credentials, logger)
  await registry.ready()

  const auth = createDeviceAuth(ctx.connection, registry, logger)
  const pending = createPendingService(ctx, { sessions: ctx.sessions, logger })
  // The in-process owner event client: dial answers settle through the
  // gateway's $events/result envelope, never by resolving the waterfall
  // directly. The gateway owns its own lifecycle (disposed on teardown);
  // a stream that never becomes ready only degrades device answering to
  // 'unavailable' (503), so it must not block — or fail — the plugin load.
  const gateway = createGatewayClient(ctx, {
    logger,
    onFrame: (frame) => pending.bindForwarded(frame),
  })
  pending.setGateway(gateway)
  gateway.ready.catch((error) => logger.warn('dial-connector: gateway stream not ready: %s', error?.message ?? error))
  // The reading records live in an optional Host service: only the Web
  // profile mounts it, so the dial treats unread as an optional feature.
  const reading = createReading(ctx, logger)
  // The projection index is an optimization over per-row token reads; it rides
  // the optional `sessionProjections` feed and degrades to tokenMeter /
  // observeSession reads where that service is absent, so it is looked up
  // with `ctx.get` and never required.
  const projections = createProjectionIndex(ctx, ctx.sessions, logger)
  const views = createViews(ctx, {
    sessionQuery: ctx.sessionQuery,
    sessions: ctx.sessions,
    agents: ctx.agents,
    tokenMeter: ctx.tokenMeter,
    pending,
    reading,
    projections,
  }, resolved, logger)
  const sse = createSseHub(ctx, views, pending, resolved, logger)
  // 配对服务要能在「重新配对」时关掉该设备的旧 SSE 流（与撤销路径对称），
  // 所以它必须晚于 sse 创建。
  const pairing = createPairing(ctx, registry, resolved, logger, sse)
  const discovery = createDiscovery(ctx, resolved, logger)
  if (discovery !== undefined) await discovery.ready
  const routes = registerRoutes(ctx, ctx.webServer, {
    pairing,
    views,
    sse,
    pending,
    registry,
    discovery,
    auth,
    logger,
  })
  const offAdminRpc = registerAdminRpc(ctx, {
    pairing,
    registry,
    discovery,
    sse,
    webServer: ctx.webServer,
    config: resolved,
    logger,
    pluginVersion: PLUGIN_VERSION,
  })

  const offAuthProvider = ctx.connection.authentication.register(auth.provider)

  /** Publish host facts to pairing approvals and discovery replies every few seconds. */
  const publishHostFacts = () => {
    const facts = hostFactsOf(ctx)
    pairing.setHostFacts(facts)
    discovery?.setHostFacts(facts)
  }
  publishHostFacts()
  const factsTimer = ctx.interval(publishHostFacts, 5000)

  logger.info('dial-connector: ready (console on the Settings page, %d device(s) loaded)', registry.count())

  ctx.effect(() => async () => {
    factsTimer()
    await offAuthProvider()
    await offAdminRpc()
    routes.dispose()
    sse.dispose()
    // The gateway goes first: stop accepting frames and refuse new result
    // envelopes before the pending entries they are bound to are failed
    // closed. (dispose is idempotent; the gateway's own effect hook may
    // already have run it.)
    gateway.dispose()
    pending.dispose()
    views.dispose()
    projections.dispose()
    pairing.dispose()
    await discovery?.dispose()
    await auth.dispose()
    registry.dispose()
  }, 'dial-connector: teardown')
}
