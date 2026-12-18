/**
 * Small stateless helpers shared by the dial-connector plugin: id/secret
 * generation, hashing, constant-time comparison, pairing codes and misc
 * guards.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** Prefix of every device bearer token this plugin issues. */
export const TOKEN_PREFIX = 'dshdial'

/**
 * The dial protocol version this build speaks. Protocol v2 (2026-12-15
 * ruling) replaced the v1 REST surface with push frames: the SSE `hello`
 * frame carries the version, the capability set and the first full list, and
 * there is no cursor back-fill — a reconnect re-aligns on `hello` alone.
 * Old v1 endpoints (`/hello`, `/sessions`, `/status`, `/read`, `/answer`,
 * `/approve`) are gone; plugin and firmware ship in lockstep.
 */
export const PROTO = 2

/** HTTP methods the session route admits; anything else gets 405 + `Allow`. */
export const SESSION_METHODS = 'GET, POST, PATCH'

/**
 * Capability flags this build advertises in the SSE `hello` frame. Firmware
 * reads `caps` to decide what it may expect; a missing flag means
 * "unsupported". The v2 set:
 * `push.list`: the session list is pushed as `list` frames (no REST list).
 * `list.split`: a `list` frame carries two mutually exclusive groups,
 * `normal[]` and `unread[]`, whose union fills `sessionsShown` slots with
 * unread sessions claiming slots first.
 * `detail.view`: `GET /sessions/<id>?view=status|tail` selects the detail
 * body or the last assistant reply (`view` omitted = `status`).
 * `session.state`: `PATCH /sessions/<id>` with `{"state":"read"}` marks a
 * session read (the Host's single global read position).
 * `tokens.byKind`: `SessionDetail.tokens.byKind` carries the estimated
 * system/tools/conversation composition of the next request's context.
 * `status.pending`: the device status vocabulary covers the `question` and
 * `approval` statuses, i.e. a running session that waits for a human.
 * `status.failed`: the device status vocabulary covers the `failed` status,
 * i.e. a session whose last finished turn ended in an execution error.
 * `status.unread`: the rows and the detail carry `unread` / `unreadFailed`,
 * and the device may mark a session read. The reading state is the Host's
 * global one, shared with the Web console, and is absent outside the Web
 * profile — the fields then read `null`.
 * `answer.question` / `answer.approval`: the device may answer a pending
 * question and approve or reject a pending approval (both via
 * `POST /sessions/<id>` with a `kind`).
 * `stats.session`: `SessionDetail.stats` carries the host `sessionStats`
 * projection — whole-log turn/step counts and wall times — or `null` when
 * the projection is unavailable.
 */
export const DIAL_CAPS = Object.freeze([
  'push.list',
  'list.split',
  'detail.view',
  'session.state',
  'tokens.byKind',
  'status.pending',
  'status.failed',
  'status.unread',
  'answer.question',
  'answer.approval',
  'stats.session',
])

/**
 * Generate one 256-bit secret as URL-safe base64 without padding.
 * @returns 43-character secret string.
 */
export function randomSecret() {
  return randomBytes(32).toString('base64url')
}

/**
 * SHA-256 of one UTF-8 string as lowercase hex.
 * @param value - string to hash.
 * @returns 64-character hex digest.
 */
export function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Length-independent constant-time string comparison. Strings of different
 * lengths compare unequal; hash digests of the same algorithm always have the
 * same length, so device verification paths stay constant-time.
 * @param left - first string.
 * @param right - second string.
 * @returns whether both strings are byte-equal.
 */
export function safeEqual(left, right) {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Read the Authorization bearer credential of one request.
 * Accepts either a `Headers` instance or a plain lowercase-keyed header record.
 * @param headers - request headers from the Connection trust request.
 * @returns the credential after `Bearer `, or undefined.
 */
export function bearerCredential(headers) {
  let raw
  if (headers && typeof headers.get === 'function') {
    raw = headers.get('authorization')
  } else if (headers && typeof headers === 'object') {
    raw = headers.authorization ?? headers.Authorization
  }
  if (typeof raw !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match === null ? undefined : match[1].trim()
}

/**
 * Parse one issued device token of the form `dshdial-<deviceId>.<secret>`.
 * @param credential - the bearer credential string.
 * @returns `{ deviceId, secret }`, or undefined when the shape does not match.
 */
export function parseDeviceToken(credential) {
  if (typeof credential !== 'string') return undefined
  const prefix = `${TOKEN_PREFIX}-`
  if (!credential.startsWith(prefix)) return undefined
  const rest = credential.slice(prefix.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1) return undefined
  const deviceId = rest.slice(0, dot)
  const secret = rest.slice(dot + 1)
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(deviceId) || secret.length < 20) return undefined
  return { deviceId, secret }
}

/**
 * Normalize one pairing code: digits only, exactly six.
 * @param value - candidate code from the dial or the owner.
 * @returns normalized code, or undefined when the input is not six digits.
 */
export function normalizeCode(value) {
  if (typeof value !== 'string') return undefined
  const digits = value.replace(/\D/g, '')
  return digits.length === 6 ? digits : undefined
}

/**
 * Clamp one number into an inclusive integer range.
 * @param value - candidate number.
 * @param min - inclusive minimum.
 * @param max - inclusive maximum.
 * @returns the clamped integer.
 */
export function clampInt(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * Extract readable text from one message's content blocks: text blocks joined
 * with newlines; reasoning and other block types are ignored.
 * @param message - an llm Message (its `content` is a block array).
 * @returns concatenated text, or '' when the message carries no text block.
 */
export function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Keep only the tail of one string, prefixing an ellipsis when trimmed.
 * @param text - full text.
 * @param maxChars - maximum characters to keep.
 * @returns the tail, at most `maxChars` characters long.
 */
export function tailText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text
  return `…${text.slice(-maxChars + 1)}`
}
