/**
 * node:http helpers shared by every route: bounded body reads, JSON responses,
 * SSE framing and error mapping.
 */

/** Maximum accepted JSON request body, in bytes. */
export const MAX_BODY_BYTES = 16384

/**
 * Read one request body with a hard size cap.
 * @param req - incoming request.
 * @param limitBytes - maximum accepted bytes.
 * @returns the raw body buffer.
 * @throws `too-large` beyond the cap.
 */
export function readBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      req.removeAllListeners('data')
      req.removeAllListeners('end')
      req.removeAllListeners('error')
      reject(error)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        fail(new Error('too-large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('error', fail)
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
  })
}

/**
 * Read and parse one JSON request body.
 * @param req - incoming request.
 * @param limitBytes - maximum accepted bytes.
 * @returns the parsed value, or undefined for an empty body.
 * @throws `too-large` or `invalid-json`.
 */
export async function readJsonBody(req, limitBytes = MAX_BODY_BYTES) {
  const raw = await readBody(req, limitBytes)
  if (raw.length === 0) return undefined
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('invalid-json')
  }
}

/**
 * Send one JSON response with no-store caching.
 * @param res - server response.
 * @param status - HTTP status.
 * @param value - JSON value to serialize.
 */
export function sendJson(res, status, value) {
  if (res.writableEnded || res.headersSent) return
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  res.end(body)
}

/**
 * Open one SSE response.
 * @param res - server response.
 * @returns `{ send, heartbeat, close }` frame helpers.
 */
export function openSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(': connected\n\n')
  return {
    /**
     * Send one named SSE event.
     * @param event - event name.
     * @param data - JSON value.
     */
    send(event, data) {
      if (res.writableEnded || res.destroyed) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    /** Send an SSE comment heartbeat that keeps intermediaries from closing. */
    heartbeat() {
      if (res.writableEnded || res.destroyed) return
      res.write(': ping\n\n')
    },
    /** End the response. */
    close() {
      if (!res.writableEnded) res.end()
    },
  }
}

/**
 * Map one thrown value onto a dial API error response.
 * @param error - the thrown value.
 * @returns `{ status, body }`.
 */
export function errorResponse(error) {
  const message = error?.message ?? 'internal error'
  switch (message) {
    case 'invalid':
    case 'invalid-json':
      return { status: 400, body: { error: message } }
    case 'not-found':
      return { status: 404, body: { error: 'not-found' } }
    case 'already-answered':
      return { status: 409, body: { error: 'already-answered' } }
    case 'too-large':
      return { status: 413, body: { error: 'too-large' } }
    case 'rate-limited':
      return { status: 429, body: { error: 'rate-limited' } }
    case 'capacity':
      return { status: 507, body: { error: 'capacity' } }
    default:
      // The reason stays in the Host log (`guarded` warns it); a device peer
      // gets no internal error text.
      return { status: 500, body: { error: 'internal' } }
  }
}

/**
 * Parse and validate the session id of one request URL tail.
 * @param rest - the decoded remainder after the route prefix.
 * @returns the session id, or undefined when malformed.
 */
export function sessionIdentifierOf(rest) {
  if (typeof rest !== 'string') return undefined
  let id
  try {
    id = decodeURIComponent(rest)
  } catch {
    // A malformed percent-sequence is a bad request, not an internal error.
    return undefined
  }
  if (id === '' || id.length > 200 || /\s/.test(id)) return undefined
  return id
}
