/**
 * Device registry over the credential seam: one `dial-connector/device-<id>`
 * grant record per paired dial. The host stores only the token hash; the
 * plaintext token lives on the device alone.
 *
 * Verification is synchronous on the request path, so the registry keeps every
 * record in memory: `ready()` preloads all records once, and the
 * `credentials/record-updated` event refreshes single entries afterwards.
 *
 * The plugin was named `m5-connecter` before v0.9.0, so records paired under
 * that build live in the legacy `m5-connecter` scope. `ready()` migrates them
 * into the current scope on startup, and a lookup that misses the current
 * scope still falls back to the legacy one, so an upgrade never forces a
 * re-pair.
 */

import { safeEqual, sha256Hex } from './util.js'

/** Credential key scope owned by this plugin. */
const SCOPE = 'dial-connector'
/** Scope used by the pre-v0.9.0 package name; read once and migrated away. */
const LEGACY_SCOPE = 'm5-connecter'
/** Credential key prefix inside the scope. */
const KEY_PREFIX = 'device-'
/**
 * A credential key is `<scope>/<id>`, and each half is a lowercase hyphenated
 * identifier. The seam never interprets the payload, so the plugin builds its
 * own keys instead of importing the seam's package.
 */
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Build the credential key of one device.
 * @param deviceId - device id.
 * @returns the `<scope>/<id>` key string.
 * @throws TypeError when a half of the key is not a valid identifier.
 */
function credentialKeyOf(deviceId) {
  const id = `${KEY_PREFIX}${deviceId}`
  for (const segment of [SCOPE, id]) {
    if (!KEY_SEGMENT_PATTERN.test(segment)) {
      throw new TypeError(`credential key segment "${segment}" must match ${String(KEY_SEGMENT_PATTERN)}`)
    }
  }
  return `${SCOPE}/${id}`
}

/**
 * Build the credential key one device had under the legacy package name.
 * @param deviceId - device id.
 * @returns the legacy `<scope>/<id>` key string.
 */
function legacyCredentialKeyOf(deviceId) {
  return `${LEGACY_SCOPE}/${KEY_PREFIX}${deviceId}`
}

/**
 * Create the device registry.
 * @param ctx - plugin context, used for the record-change listener and logger.
 * @param credentials - the credential seam service.
 * @param logger - plugin logger.
 * @returns the registry API.
 */
export function createDeviceRegistry(ctx, credentials, logger) {
  /** deviceId → stored record payload. */
  const byId = new Map()
  /** deviceId → reloading promise, so concurrent misses share one read. */
  const reloading = new Map()
  let readyPromise = undefined

  const offRecordUpdated = ctx.on('credentials/record-updated', (key) => {
    const deviceId = deviceIdOfKey(typeof key === 'string' ? key : String(key ?? ''))
    if (deviceId !== undefined) void reload(deviceId)
  })

  /**
   * Build the credential key of one device.
   * @param deviceId - device id.
   * @returns the branded credential key.
   */
  const keyOf = (deviceId) => credentialKeyOf(deviceId)

  /**
   * Recover the device id from one credential key.
   * @param key - `<scope>/<id>` key string.
   * @returns the device id, or undefined for foreign keys. The legacy scope is
 *   recognized too, so a record updated under the old name still refreshes.
   */
  function deviceIdOfKey(key) {
    if (typeof key !== 'string') return undefined
    const scope = key.startsWith(`${SCOPE}/`)
      ? SCOPE
      : key.startsWith(`${LEGACY_SCOPE}/`)
        ? LEGACY_SCOPE
        : undefined
    const rest = scope === undefined ? undefined : key.slice(scope.length + 1)
    if (rest === undefined || !rest.startsWith(KEY_PREFIX)) return undefined
    return rest.slice(KEY_PREFIX.length)
  }

  /**
   * Whether one stored grant payload is a well-formed dial device record.
   * @param stored - the record read from the credential seam.
   * @returns the payload when well-formed, else undefined.
   */
  function devicePayloadOf(stored) {
    if (!stored || stored.kind !== 'grant') return undefined
    const p = stored.payload
    if (typeof p !== 'object' || p === null) return undefined
    if (p.kind !== 'dial-device' || typeof p.deviceId !== 'string' || typeof p.tokenHash !== 'string') return undefined
    return p
  }

  /**
   * Read one record from the credential seam into the cache.
   * @param deviceId - device id.
   * @returns the payload, or undefined when absent or malformed.
   */
  async function reload(deviceId) {
    const existing = reloading.get(deviceId)
    if (existing !== undefined) return existing
    const promise = (async () => {
      let payload
      try {
        payload = devicePayloadOf(await credentials.readRecord(keyOf(deviceId)))
        if (payload === undefined) {
          // A record paired under the pre-v0.9.0 package name still lives in
          // the legacy scope; read it from there until the migration moves it.
          payload = devicePayloadOf(await credentials.readRecord(legacyCredentialKeyOf(deviceId)))
        }
      } catch (error) {
        logger.warn('dial-connector: reading device record %s failed: %s', deviceId, error?.message ?? error)
        payload = undefined
      }
      if (payload === undefined) byId.delete(deviceId)
      else byId.set(deviceId, payload)
      reloading.delete(deviceId)
    })()
    reloading.set(deviceId, promise)
    return promise
  }

  /**
   * Move the records paired under the legacy package name into the current
   * scope. The token hash travels with the payload, so a device paired before
   * the rename keeps working without a re-pair; the legacy record is dropped
   * once the copy landed.
   * @param legacyIds - device ids found under the legacy scope.
   */
  async function migrateLegacyRecords(legacyIds) {
    for (const deviceId of legacyIds) {
      const legacyKey = legacyCredentialKeyOf(deviceId)
      let stored
      try {
        stored = await credentials.readRecord(legacyKey)
      } catch (error) {
        logger.warn('dial-connector: reading legacy device record %s failed: %s', deviceId, error?.message ?? error)
        continue
      }
      const payload = devicePayloadOf(stored)
      if (payload === undefined) continue
      try {
        await credentials.modifyRecord(keyOf(deviceId), () => ({ kind: 'grant', payload }))
        await credentials.deleteRecord(legacyKey)
        logger.info('dial-connector: migrated device record %s out of the legacy scope', deviceId)
      } catch (error) {
        logger.warn('dial-connector: migrating legacy device record %s failed: %s', deviceId, error?.message ?? error)
      }
    }
  }

  return {
    /**
     * Preload every stored device record. Call once before serving requests.
     */
    async ready() {
      readyPromise ??= (async () => {
        const entries = await credentials.listRecords()
        const ids = new Set()
        const legacyIds = new Set()
        for (const entry of entries ?? []) {
          const key = entry?.key
          const text = typeof key === 'string' ? key : String(key ?? '')
          if (text.startsWith(`${LEGACY_SCOPE}/`)) {
            const legacyId = deviceIdOfKey(text)
            if (legacyId !== undefined) legacyIds.add(legacyId)
            continue
          }
          const deviceId = deviceIdOfKey(text)
          if (deviceId !== undefined) ids.add(deviceId)
        }
        await migrateLegacyRecords(legacyIds)
        await Promise.all([...new Set([...ids, ...legacyIds])].map((id) => reload(id)))
      })()
      return readyPromise
    },

    /**
     * Synchronous token verification for the authentication hot path.
     * @param deviceId - device id from the presented token.
     * @param token - the complete presented credential `dshdial-<id>.<secret>`.
     * @returns the stored record, or undefined when unknown or mismatched.
     */
    verifySync(deviceId, token) {
      const record = byId.get(deviceId)
      if (record === undefined) return undefined
      return safeEqual(record.tokenHash, sha256Hex(token)) ? record : undefined
    },

    /**
     * Persist one paired device and cache it.
     * @param device - `{ deviceId, name, token, ip }` of the approved dial.
     */
    async add(device) {
      const payload = {
        kind: 'dial-device',
        v: 1,
        deviceId: device.deviceId,
        name: String(device.name ?? '').slice(0, 64),
        tokenHash: sha256Hex(device.token),
        createdAt: Date.now(),
        lastSeenAt: 0,
        /*
         * 配对时刻就记下地址：管理页第一眼看到的 IP 来自这里，
         * 而「最近活跃」的 IP 要等设备下一次带认证请求过来才更新。
         */
        lastSeenIp: typeof device.ip === 'string' ? device.ip.slice(0, 64) : '',
      }
      await credentials.modifyRecord(keyOf(device.deviceId), () => ({ kind: 'grant', payload }))
      byId.set(device.deviceId, payload)
    },

    /**
     * Update last-seen facts of one device, best effort.
     * @param deviceId - device id.
     * @param facts - `{ ip }` observed on an authenticated request.
     */
    async touch(deviceId, facts = {}) {
      const record = byId.get(deviceId)
      if (record === undefined) return
      const ip = typeof facts.ip === 'string' ? facts.ip.slice(0, 64) : record.lastSeenIp
      if (Date.now() - (record.lastSeenAt ?? 0) < 60000 && ip === record.lastSeenIp) return
      const next = { ...record, lastSeenAt: Date.now(), lastSeenIp: ip }
      await credentials.modifyRecord(keyOf(deviceId), () => ({ kind: 'grant', payload: next }))
      byId.set(deviceId, next)
    },

    /**
     * Remove one paired device.
     * @param deviceId - device id to revoke.
     */
    async remove(deviceId) {
      await credentials.deleteRecord(keyOf(deviceId))
      byId.delete(deviceId)
    },

    /**
     * List every stored device record.
     * @returns records sorted by creation time.
     */
    list() {
      return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)
    },

    /**
     * Number of paired devices, enforced at pairing time.
     * @returns count of stored devices.
     */
    count() {
      return byId.size
    },

    /**
     * Whether one device id is already paired.
     *
     * Used by the pairing service: a device that wiped its own credentials
     * (factory reset) asks to pair again under the **same** device id — the
     * id is derived from the MAC, so it survives a reset. That re-pair must
     * not be refused for "capacity", and the console must show it as a
     * re-pair of a known device rather than as a brand-new one.
     *
     * @param deviceId - the device id to look for.
     * @returns whether a record exists.
     */
    has(deviceId) {
      return byId.has(deviceId)
    },

    /**
     * Release the record-change listener.
     */
    dispose() {
      offRecordUpdated()
    },
  }
}
