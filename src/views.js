/**
 * Dial view assembly: session list and session detail projected for the dial
 * screen, with small bounded caches so the dial's push cadence stays cheap on
 * the host.
 *
 * Protocol v2 shape: the list is **two mutually exclusive ordered groups** —
 * `unread[]` (time-descending) and `normal[]` (status-rank, then newest
 * first) — whose union fills `sessionsShown` slots with the unread group
 * claiming slots first. A list row is slim (`id/title/status/queued/unread/
 * unreadFailed/createdAt/pendingKind/tokens`); the pending body and the
 * failure live only in the detail. The detail also answers `view=tail`, which
 * returns just the last assistant reply.
 *
 * Data sources (dsh 0.3):
 * - `ctx.sessions.list()` — the live corpus, in memory (no listing cost).
 * - `ctx.sessionQuery.listSessions()` — the logical corpus; the cold half of
 *   it comes from the persistence root, so it is read at most once per
 *   `corpusTtlMs` (see `corpus.js`) and never on an event-driven rebuild.
 * - `ctx.sessionQuery.readTitleSnapshots(ids)` — folded titles.
 * - `ctx.sessionQuery.observeSession(id)` — header/events/projections baseline
 *   (detail only; the observation lease is released when done).
 * - `ctx.sessionQuery.getListMetadata(session)` — synchronous blank/prompt fold.
 * - `ctx.agents` — live status, inbox queue, turn/step boundaries.
 * - `pending` — the pending human interaction of a live session.
 * - `reading` — the Host's global read position (unread / mark read).
 * - `projections` — the in-memory `sessionProjections` index; the list rows
 *   and the detail prefer it for token reads and fall back to
 *   `ctx.tokenMeter.contextPressure(session)` / `observeSession` projections.
 * - `ctx.get('sessionProjectionCache')` — optional zero-I/O cold projection
 *   hints. dsh 0.3 serves them as raw checkpoint rows through
 *   `checkpointRowsForHeader(header, options?)`; pre-0.3 hosts expose the
 *   decoded `cachedSnapshot(header, keys)` face, which stays as a fallback.
 * - projections `tokenUsage` / `contextPressure` / `contextBreakdown` — provider
 *   usage, provider pressure, and the heuristic system/tools/message composition.
 * - projection `sessionStats` — whole-log turn/step counts and wall times
 *   (dsh 0.3), carried by the detail only, never by a list row.
 */

import { createCorpus } from './corpus.js'
import { messageText, tailText } from './util.js'

/** Fallback title when a session has no folded title yet. */
const UNTITLED = { en: 'Untitled session', zh: '未命名会话' }

/**
 * The one `tokens.byKind` shape for "no split available": cold/degraded
 * sessions and a missing projection all answer with this frozen object, so
 * the firmware parser always sees the same keys and `source: "unknown"`
 * sends it back to the single pressure ring.
 */
const UNKNOWN_BY_KIND = Object.freeze({
  system: null,
  tools: null,
  conversation: null,
  other: null,
  total: null,
  source: 'unknown',
})

/** Upper bound on folded-title cache entries; oldest-inserted is evicted first. */
const TITLE_CACHE_LIMIT = 1024
/** Upper bound on detail cache entries; oldest-inserted is evicted first. */
const DETAIL_CACHE_LIMIT = 32
/** How long a folded-title cache entry stays fresh before a re-read. */
const TITLE_TTL_MS = 30000
/** How long a detail cache entry stays fresh before a re-hydrate. */
const DETAIL_TTL_MS = 2000

/**
 * Insert one entry into a bounded Map, evicting the oldest-inserted entry
 * (insertion order, not access order) while the cap is exceeded.
 * @param map - the bounded Map.
 * @param key - the key to set.
 * @param value - the value to store.
 * @param cap - maximum entry count.
 */
function cacheSet(map, key, value, cap) {
  map.set(key, value)
  while (map.size > cap) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Create the dial view service.
 * @param ctx - plugin context for events and logging.
 * @param services - `{ sessionQuery, sessions, agents, tokenMeter, pending, reading, projections }`.
 * @param config - resolved plugin config.
 * @param logger - plugin logger.
 * @returns the view API.
 */
export function createViews(ctx, services, config, logger) {
  const { sessionQuery, sessions, agents, tokenMeter, pending, reading, projections } = services

  /** The corpus: the live sessions from memory, the cold ones from a snapshot. */
  const corpus = createCorpus({ sessionQuery, sessions }, config, logger)

  /** sessionId → { at, title } folded-title cache; `title` is undefined when
   *  the session has no folded title (raw, before the UNTITLED fallback). */
  const titleCache = new Map()
  /** sessionId → { at, detail } detail cache. */
  const detailCache = new Map()
  /** sessionId → the failure of the last finished turn, when it ended in error. */
  const failures = new Map()
  /** sessionId → the time of the last observed turn end, when one was seen. */
  const turnEndTimes = new Map()

  // The detail cache is invalidated by the events that change a session's
  // content; the list itself is rebuilt on demand. A `session/title` event
  // also drops the folded-title entry, so a rename shows up on the next
  // rebuild instead of waiting out the title TTL.
  const offSessionEvent = ctx.on('session/event', (session, event) => {
    if (session?.id !== undefined) {
      detailCache.delete(session.id)
      if (event?.type === 'session/title') titleCache.delete(session.id)
    }
    // A turn that ends in an error is the Host's own notion of a failed
    // completion: `ctx.sessionStatus` records the same `turn/end` reason and
    // the Web GUI renders it as a failed chip. A turn that ends any other way
    // clears the mark, and so does a new turn — the mark describes the last
    // finished turn, not the session's history.
    if (event?.type === 'turn/end') {
      turnEndTimes.set(session.id, event.time ?? Date.now())
      if (event.data?.reason?.kind === 'error') {
        const error = event.data.reason.error
        failures.set(session.id, {
          message: typeof error?.message === 'string' ? error.message : 'the turn failed',
          code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
        })
      } else {
        failures.delete(session.id)
      }
    } else if (event?.type === 'turn/start') {
      failures.delete(session.id)
    }
  })
  const offAgentDisposed = ctx.on('agent/disposed', (payload) => {
    if (payload?.agent?.id !== undefined) detailCache.delete(payload.agent.id)
    // The session may have left the live set and become a cold one. The cold
    // snapshot must be refreshed for the dial's list to show it, so the next
    // rebuild walks the root instead of waiting out the TTL.
    if (payload?.agent?.session?.header?.origin === undefined) corpus.invalidate()
  })
  // The same fact, from the session store itself: a disposed session is no
  // longer live, so it belongs to the cold half of the corpus. Its caches go
  // with it — a recycled id must not resurrect a stale title/detail/failure.
  const offSessionDisposed = ctx.on('session/disposed', (session) => {
    const id = session?.id
    if (id !== undefined) {
      titleCache.delete(id)
      detailCache.delete(id)
      failures.delete(id)
      turnEndTimes.delete(id)
    }
    if (session?.header?.origin === undefined) corpus.invalidate()
  })
  // A pending interaction raises no session event, so the detail would keep
  // serving the status and the pending facts of before it opened.
  const offPending = pending.subscribe((sessionId) => {
    detailCache.delete(sessionId)
  })

  /**
   * Whether one session is a root session the dial should list.
   * @param header - cloned session header.
   * @returns true for ordinary top-level sessions.
   */
  function isRootSession(header) {
    return header?.origin === undefined
  }

  /**
   * Fold the lifecycle state of one session's events.
   * @param events - the session's events, oldest first.
   * @returns `{ turn, step, stepOpen, lastTurnStartAt, lastTurnEndAt, lastUser, lastAssistant, model }`.
   */
  function foldEvents(events) {
    let turn = 0
    let step = 0
    let stepOpen = false
    let lastTurnStartAt = null
    let lastTurnEndAt = null
    let lastUser = null
    let lastAssistant = null
    let model = null
    for (const event of events) {
      switch (event.type) {
        case 'turn/start':
          turn = event.data.turn
          lastTurnStartAt = event.time
          lastTurnEndAt = null
          break
        case 'turn/end':
          lastTurnEndAt = event.time
          break
        case 'step/start':
          step = event.data.step
          stepOpen = true
          break
        case 'step/end':
          stepOpen = false
          break
        case 'user/message': {
          // A `user/message` event carries the message itself; only the
          // assistant and tool events wrap theirs in `data.message`.
          const text = messageText(event.data)
          if (text !== '') lastUser = { text: tailText(text, 200), at: event.time }
          break
        }
        case 'assistant/message': {
          const text = messageText(event.data.message)
          if (text !== '') {
            lastAssistant = { text: tailText(text, config.detailTailChars), at: event.time, interrupted: event.data.interrupted === true }
          }
          const source = event.data.message?.source
          if (typeof source?.provider === 'string' && typeof source?.model === 'string' && source.model !== '') {
            model = { provider: source.provider, model: source.model }
          }
          break
        }
        default:
          break
      }
    }
    return { turn, step, stepOpen, lastTurnStartAt, lastTurnEndAt, lastUser, lastAssistant, model }
  }

  /**
   * The cached projection hints of one cold session: its blank flag and its
   * title, read from the Host's in-memory projection cache.
   *
   * dsh 0.3 serves the cache as raw checkpoint rows — one record per session,
   * `key → { ver, seq, val }` with the projection state value in `val` (the
   * `title` unit folds to a string, `sessionListMetadata` to
   * `{ blank, lastPromptAt }`) — through `checkpointRowsForHeader(header,
   * options?)`. A record written under a lower Session format is refused by
   * the default read; a listing may still borrow its *title* from the
   * `acceptLowerFormatVersion: true` read (the same second read the Host's
   * own cold list does), but its `blank` flag is not trusted across the
   * format edge — an untrusted blank stays "unknown", so the session stays
   * visible.
   *
   * Hosts before 0.3 expose the decoded-snapshot face `cachedSnapshot(header,
   * keys)` (+ `cachedPredecessorTitle`); that path stays as a fallback so the
   * plugin runs on both host generations.
   *
   * The cache holds one checkpoint per session — the complete projection cut
   * of that session's log — so both values are free: the Host's own session
   * list reads cold rows exactly this way. A missing record is *unknown*, not
   * "no title": the caller then falls back to the Host's title read.
   * A `null`/absent title row is not authoritative: the checkpoint can lag a
   * rename, so the caller falls back to the Host's title read instead of
   * treating it as "untitled".
   * @param header - the cold session's header.
   * @returns `{ blank, title }`, or undefined when the cache is absent or
   * carries no usable row.
   */
  function coldHintOf(header) {
    const cache = ctx.get?.('sessionProjectionCache')
    if (cache === undefined) return undefined
    try {
      if (typeof cache.checkpointRowsForHeader === 'function') {
        const rows = cache.checkpointRowsForHeader(header)
        if (rows !== undefined && typeof rows === 'object') {
          return { blank: blankOfRows(rows), title: titleOfRows(rows) }
        }
        // A record written under a lower Session format still lends its title
        // (the Host's own cold list does the same second read); its blank flag
        // is not trusted across the format edge.
        const legacy = cache.checkpointRowsForHeader(header, { acceptLowerFormatVersion: true })
        if (legacy === undefined || typeof legacy !== 'object') return undefined
        return { blank: undefined, title: titleOfRows(legacy) }
      }
      if (typeof cache.cachedSnapshot !== 'function') return undefined
      const snapshot = cache.cachedSnapshot(header, ['sessionListMetadata', 'title'])
      if (snapshot === undefined) {
        // A checkpoint of a predecessor lifecycle still carries a genuine
        // title (the Host exposes it as a listing hint).
        const predecessor = typeof cache.cachedPredecessorTitle === 'function'
          ? cache.cachedPredecessorTitle(header)
          : undefined
        if (predecessor === undefined) return undefined
        return { blank: undefined, title: titleOfBlock(predecessor) }
      }
      const blank = snapshot.values?.sessionListMetadata?.blank
      return { blank: typeof blank === 'boolean' ? blank : undefined, title: titleOfBlock(snapshot) }
    } catch (error) {
      logger.warn('dial-connector: cached hints for %s failed: %s', header?.id, error?.message ?? error)
      return undefined
    }
  }

  /**
   * The blank flag of one checkpoint's `sessionListMetadata` row: the raw row
   * value is the unit state `{ blank, lastPromptAt }`; anything else reads as
   * "unknown" rather than a guess.
   * @param rows - the checkpoint rows of one session.
   * @returns `true`/`false` when the row proves blankness, otherwise undefined.
   */
  function blankOfRows(rows) {
    const blank = rows?.sessionListMetadata?.val?.blank
    return typeof blank === 'boolean' ? blank : undefined
  }

  /**
   * The folded title of one checkpoint's `title` row. The `title` unit folds
   * to a plain string (or `null` before the first `session/title`), so a
   * non-string value reads as "no usable row" — the caller then pays for the
   * Host's title read instead of trusting a shape mismatch.
   * @param rows - the checkpoint rows of one session.
   * @returns the title string, or undefined when the row carries none.
   */
  function titleOfRows(rows) {
    const title = rows?.title?.val
    return typeof title === 'string' && title !== '' ? title : undefined
  }

  /**
   * The title of one projection block.
   * @param block - a projection snapshot.
   * @returns the title string, or undefined when the block carries none.
   */
  function titleOfBlock(block) {
    const title = block?.values?.title
    return typeof title === 'string' && title !== '' ? title : undefined
  }

  /**
   * Read the raw folded titles of several sessions through the cache.
   *
   * `readTitleSnapshots` hydrates the whole log of every session it is asked
   * for, so a cold session costs its entire log here. Cache misses go to the
   * host in ONE batched call: the API takes many ids for exactly this.
   * Folding them one at a time for every root session (v0.6.0) made each
   * list rebuild load every session while the cache was cold, which the
   * dial's 400 ms poll budget could not absorb.
   * @param sessionIds - session ids, in input order.
   * @returns the raw titles, undefined where none was folded.
   */
  async function hostTitlesOf(sessionIds) {
    const missing = []
    for (const id of sessionIds) {
      const cached = titleCache.get(id)
      if (cached === undefined || Date.now() - cached.at >= TITLE_TTL_MS) missing.push(id)
    }
    if (missing.length > 0) {
      let observations = []
      try {
        observations = await sessionQuery.readTitleSnapshots(missing)
      } catch (error) {
        logger.warn('dial-connector: title read for %d session(s) failed: %s', missing.length, error?.message ?? error)
      }
      const at = Date.now()
      missing.forEach((id, index) => {
        const observation = observations[index]
        const title = observation?.status === 'fulfilled' ? observation.value.title?.title : undefined
        cacheSet(titleCache, id, { at, title: typeof title === 'string' && title !== '' ? title : undefined }, TITLE_CACHE_LIMIT)
      })
    }
    return sessionIds.map((id) => titleCache.get(id)?.title)
  }

  /**
   * Read the dial display titles of the given rows.
   *
   * A cold row's title comes from the cached projection hint when that hint
   * carries one — free, and the same source the Host's own cold list uses.
   * A live row, a cold row whose checkpoint is missing, and a cold row whose
   * checkpoint says "no title" (it can lag a rename) pay for the Host's title
   * read in one batched call.
   * @param rows - the rows to title, in output order.
   * @param byId - sessionId → corpus record.
   * @param hints - sessionId → cached hint.
   * @returns the titles, never empty.
   */
  async function titlesOf(rows, byId, hints) {
    const titles = new Array(rows.length).fill(undefined)
    const missingIds = []
    const missingIndexes = []
    rows.forEach((row, index) => {
      const hint = hints.get(row.id)
      const record = byId.get(row.id)
      if (record?.live !== true && typeof hint?.title === 'string') {
        titles[index] = hint.title
        return
      }
      missingIds.push(row.id)
      missingIndexes.push(index)
    })
    if (missingIds.length > 0) {
      const hostTitles = await hostTitlesOf(missingIds)
      missingIndexes.forEach((index, position) => {
        titles[index] = hostTitles[position]
      })
    }
    return titles.map((title) => title ?? UNTITLED.zh)
  }

  /**
   * Whether one listed session has proven to have never started a turn.
   *
   * Live sessions answer from the synchronous list-metadata projection; cold
   * sessions from the persisted projection cache (a zero-I/O table read). A
   * cache miss or any failure yields `undefined` — "unknown" — and the caller
   * keeps the session visible rather than hiding it on a guess.
   * @param record - one corpus record.
   * @param hint - the record's cached projection hint, when it has one.
   * @returns `true` when blank is proven, `false` when not blank, otherwise undefined.
   */
  function blankOf(record, hint) {
    try {
      if (record.live) {
        const session = sessions.get(record.header.id)
        if (session !== undefined) {
          const blank = sessionQuery.getListMetadata(session)?.blank
          if (typeof blank === 'boolean') return blank
        }
        return undefined
      }
      const blank = hint?.blank
      return typeof blank === 'boolean' ? blank : undefined
    } catch (error) {
      logger.warn('dial-connector: blank check for %s failed: %s', record.header.id, error?.message ?? error)
      return undefined
    }
  }

  /**
   * Whether live agent activity keeps a blank session on the dial.
   *
   * The first `user/message` of a session lands only after its `turn/start`,
   * so a session whose first message is queued is still `blank`; hiding it
   * then would swallow a message the user just sent.
   * @param sessionId - session id.
   * @returns true when a running agent or a non-empty inbox owns the session.
   */
  function agentActive(sessionId) {
    const agent = agents.get(sessionId)
    if (agent === undefined) return false
    return agent.status === 'running' || agent.inbox.nextTurn.length > 0
  }

  /**
   * Map the host's `contextBreakdown` projection onto the dial's `byKind`.
   *
   * The three buckets are the meter's fixed-density heuristic prices, so:
   * `tools` covers only the newest request envelope's tool schemas (tool-call
   * arguments and tool results are surface nodes priced into `conversation`),
   * `other` stays 0 (the estimator has no residual bucket), and `total` is a
   * composition sum that systematically deviates from the provider-anchored
   * `pressureTokens` — the estimator underprices CJK text and JSON schemas.
   * @param breakdown - the `contextBreakdown` projection value, if present.
   * @returns the `byKind` object, or the unified unknown shape.
   */
  function byKindOf(breakdown) {
    if (breakdown === undefined || breakdown === null) return UNKNOWN_BY_KIND
    const { systemTokens, toolsTokens, messageTokens } = breakdown
    const valid = [systemTokens, toolsTokens, messageTokens]
      .every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0)
    if (!valid) return UNKNOWN_BY_KIND
    return {
      system: systemTokens,
      tools: toolsTokens,
      conversation: messageTokens,
      other: 0,
      total: systemTokens + toolsTokens + messageTokens,
      source: 'estimated',
    }
  }

  /**
   * Map the host's `sessionStats` projection onto the dial's `stats` block:
   * the whole-log counts and wall times the Host folds from step boundaries,
   * stream first tokens and tool pairs (`turns`, `steps`, `llmMs`, `toolMs`,
   * `ttftMs`, `ttftSteps`, `decodeMs`, `decodeTokens`).
   *
   * The block travels in the detail only — a list row never carries it, so
   * the list keeps its cost profile. A missing projection or any field that
   * is not a non-negative number reads as `null` ("unavailable"), never as a
   * partial guess; the firmware treats `null` as "no stats card".
   * @param stats - the `sessionStats` projection value, if present.
   * @returns the eight-field stats object, or null when unavailable.
   */
  function statsOf(stats) {
    if (stats === undefined || stats === null || typeof stats !== 'object') return null
    const { turns, steps, llmMs, toolMs, ttftMs, ttftSteps, decodeMs, decodeTokens } = stats
    const isCount = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0
    const isDuration = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
    if (!isCount(turns) || !isCount(steps) || !isDuration(llmMs) || !isDuration(toolMs)
      || !isDuration(ttftMs) || !isCount(ttftSteps) || !isDuration(decodeMs) || !isDuration(decodeTokens)) {
      return null
    }
    return { turns, steps, llmMs, toolMs, ttftMs, ttftSteps, decodeMs, decodeTokens }
  }

  /**
   * The derived device status of one session.
   *
   * A session without a live agent is `cold`: it has no interaction and no
   * token reading is possible. A running agent with a pending human
   * interaction reports that interaction's kind (`question` or `approval`),
   * a running agent without one is `running`, and an idle agent is `failed`
   * when its last finished turn ended in an error, `idle` otherwise —
   * `idle` also covers "the input is queued in the inbox but the driver was
   * not woken", the old `queued` status that no longer exists.
   *
   * `failed` refines `idle` exactly as `question` and `approval` refine
   * `running`, so no value ever means two things. A session without an agent
   * stays `cold`: its failure is history, and the session is not interactive
   * any more.
   * @param sessionId - the session identity.
   * @param agent - the live agent of the session, if any.
   * @param pendingKind - the pending interaction kind, or null.
   * @returns `'running'`, `'question'`, `'approval'`, `'failed'`, `'idle'` or `'cold'`.
   */
  function deriveStatus(sessionId, agent, pendingKind) {
    if (agent === undefined) return 'cold'
    if (agent.status === 'running') return pendingKind ?? 'running'
    return failures.has(sessionId) ? 'failed' : 'idle'
  }

  /**
   * The visible corpus: the live sessions from memory, the cold ones from the
   * corpus snapshot.
   *
   * The Host's own ordering is reproduced here (newest first, id as the
   * tie-break), so the dial's rows keep the order the Host's session list
   * shows. A session that is live wins over its own cold record.
   * @returns the corpus records.
   */
  async function corpusRecords() {
    const live = corpus.liveRecords()
    const cold = await corpus.coldRecords()
    const records = new Map()
    for (const record of cold) records.set(record.header.id, record)
    for (const record of live) records.set(record.header.id, record)
    return [...records.values()].sort((a, b) => {
      const byTime = (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0)
      return byTime !== 0 ? byTime : String(a.header.id).localeCompare(String(b.header.id))
    })
  }

  /**
   * The list-row token pair from the in-memory projection index, or null when
   * the index has no usable pressure for the session.
   * @param sessionId - session id.
   * @returns `{ pressure, contextWindow }`, or null.
   */
  function projectedTokensOf(sessionId) {
    const state = projections?.stateOf(sessionId)
    const pressure = state?.contextPressure
    if (pressure === undefined) return null
    const tokens = { pressure: pressure.pressureTokens ?? null, contextWindow: pressure.contextWindow ?? null }
    return tokens.pressure === null && tokens.contextWindow === null ? null : tokens
  }

  /**
   * Build the two dial list groups in two phases.
   *
   * Phase 1 ranks every visible session from in-memory facts (live agent,
   * pending set, reading state), splits it into the `unread[]` and `normal[]`
   * groups and takes the slots — the unread group claims slots first, the
   * normal group fills the remainder — so an unread session is never cut by
   * the slot limit. Phase 2 reads titles (one batched call) and context
   * pressure for the selected rows only, which keeps a list proportional to
   * the slot count, not to the corpus.
   *
   * The blank-session filter runs before the split: a session that never
   * started a turn, never got a title and has no agent activity is corpus
   * noise the dial's slots should not spend.
   * @returns `{ normal, unread }` rows; the two groups are mutually exclusive.
   */
  async function buildListRows() {
    const records = (await corpusRecords()).filter((record) => isRootSession(record.header))

    // The cached projection hints of the cold records: one in-memory table
    // read each, answering both "is it blank" and "what is its title".
    const hints = new Map()
    for (const record of records) {
      hints.set(record.header.id, record.live ? undefined : coldHintOf(record.header))
    }

    const hidden = new Set()
    const blankCandidates = []
    for (const record of records) {
      const hint = hints.get(record.header.id)
      if (blankOf(record, hint) !== true) continue
      if (agentActive(record.header.id)) continue
      blankCandidates.push(record)
    }
    if (blankCandidates.length > 0) {
      // A blank candidate is hidden only when the Host's title read proves it
      // never got a title. The cached checkpoint's title row is *not*
      // authoritative — it can lag the log (a rename whose checkpoint has not
      // landed yet) — so the log read is the safety net that keeps a
      // renamed-but-blank session visible. Usually zero to two candidates pay.
      const titles = await hostTitlesOf(blankCandidates.map((record) => record.header.id))
      blankCandidates.forEach((record, index) => {
        if (titles[index] === undefined) hidden.add(record.header.id)
      })
    }

    // Phase 1 - ranking from facts that need no session-log read: the live
    // agent, the pending set and the reading state are all in memory. Every
    // visible session is ranked, so an unread one can claim a slot before the
    // slice; only the rows that survive the slice pay for a title.
    const byId = new Map(records.map((record) => [record.header.id, record]))
    const ranked = records
      .filter((record) => !hidden.has(record.header.id))
      .map((record) => {
        const id = record.header.id
        const agent = agents.get(id)
        return {
          id,
          status: deriveStatus(id, agent, pending.statusOf(id)),
          queued: agent === undefined ? 0 : agent.inbox.nextTurn.length,
          unread: reading.stateOf(id)?.unread ?? null,
          createdAt: record.header.createdAt,
        }
      })
    // The two mutually exclusive groups. The unread group is time-descending
    // (the moment it became unread, newest first); the normal group keeps the
    // status-rank order (running above question above approval above failed
    // above idle above cold, newest first within a rank).
    const unreadRows = ranked.filter((row) => row.unread === true)
    const normalRows = ranked.filter((row) => row.unread !== true)
    unreadRows.sort((a, b) => unreadOrder(b) - unreadOrder(a))
    normalRows.sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt)
    // Selection: the unread group claims slots first (up to the whole limit),
    // the normal group fills the remainder. There is no separate unread cap.
    const unreadSel = unreadRows.slice(0, config.sessionsShown)
    const normalSel = normalRows.slice(0, config.sessionsShown - unreadSel.length)

    // Phase 2 - the per-session reads, for the selected rows only. One
    // batched title read covers all of them; the cache serves the rest.
    const selected = [...normalSel, ...unreadSel]
    const titles = await titlesOf(selected, byId, hints)
    const rows = selected.map((row, index) => buildRow(row, titles[index], byId))
    return {
      normal: rows.slice(0, normalSel.length),
      unread: rows.slice(normalSel.length),
    }

    /**
     * Assemble one slim list row. The pending body, the failure and the cwd
     * are deliberately absent — they live only in the detail.
     * @param row - one ranked row.
     * @param title - its display title.
     * @param byId - sessionId → corpus record.
     * @returns the list row.
     */
    function buildRow(row, title, byId) {
      const id = row.id
      const record = byId.get(id)
      // Tokens: the in-memory projection index first; a live row the index has
      // no reading for falls back to the cheap live pressure read. A cold row
      // stays null — reading a cold session's pressure would mean hydrating
      // its whole log, which a list row must never pay for.
      let tokens = projectedTokensOf(id)
      if (tokens === null && record.live) {
        const session = sessions.get(id)
        if (session !== undefined) {
          try {
            const pressure = tokenMeter.contextPressure(session)
            const candidate = { pressure: pressure.pressureTokens ?? null, contextWindow: pressure.contextWindow ?? null }
            tokens = candidate.pressure === null && candidate.contextWindow === null ? null : candidate
          } catch (error) {
            logger.warn('dial-connector: pressure read for %s failed: %s', id, error?.message ?? error)
          }
        }
      }
      const readingState = reading.stateOf(id)
      return {
        id,
        title,
        status: row.status,
        queued: row.queued,
        unread: row.unread,
        unreadFailed: readingState?.unreadFailed ?? null,
        createdAt: row.createdAt,
        pendingKind: pending.statusOf(id),
        tokens,
      }
    }

    /**
     * The order of one unread row: by the moment it became unread, newest
     * first. The moment is the last observed turn end; a session that became
     * unread before the plugin started has no observation, so it falls back
     * to its creation time.
     * @param row - one list row.
     * @returns numeric timestamp.
     */
    function unreadOrder(row) {
      return turnEndTimes.get(row.id) ?? row.createdAt
    }

    /**
     * Sort rank: running above question above approval above failed above idle above cold.
     * @param row - one list row.
     * @returns numeric rank.
     */
    function rank(row) {
      switch (row.status) {
        case 'running': return 5
        case 'question': return 4
        case 'approval': return 3
        case 'failed': return 2
        case 'idle': return 1
        default: return 0
      }
    }
  }

  /**
   * Build one session's dial detail view.
   *
   * The observation is a single-session read with a lease that is released
   * when the fold is done; the result is cached for `DETAIL_TTL_MS` and the
   * cache is dropped by the events that change the session's content. Token
   * reads prefer the in-memory projection index and fall back to the
   * observation's own projections.
   * @param sessionId - session id string.
   * @returns the detail projection, or undefined when the session is unknown.
   */
  async function detailOf(sessionId) {
    const cached = detailCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < DETAIL_TTL_MS) return cached.detail
    let observation
    try {
      observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'all' })
    } catch (error) {
      const code = error?.code ?? ''
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      // A cold session can fail to hydrate (no persistence provider mounted,
      // a corrupt log). The dial still shows the row, so degrade the detail
      // instead of answering 500 for a session the list already named.
      logger.warn('dial-connector: detail for %s degraded: %s', sessionId, error?.message ?? error)
      const degraded = degradedDetail(sessionId)
      cacheSet(detailCache, sessionId, { at: Date.now(), detail: degraded }, DETAIL_CACHE_LIMIT)
      return degraded
    }
    try {
      const events = observation.events
      const fold = foldEvents(events)
      const agent = agents.get(sessionId)
      const live = agent !== undefined
      const status = deriveStatus(sessionId, agent, pending.statusOf(sessionId))
      const queued = live ? agent.inbox.nextTurn.length : 0
      const running = live && agent.status === 'running'

      const values = observation.projections?.values ?? {}
      const state = projections?.stateOf(sessionId)
      const usage = state?.tokenUsage ?? values.tokenUsage ?? null
      const pressure = state?.contextPressure ?? values.contextPressure ?? null
      const byKind = byKindOf(state?.contextBreakdown ?? values.contextBreakdown)
      const stats = statsOf(values.sessionStats)

      let elapsedMs = null
      if (running && fold.lastTurnStartAt !== null) elapsedMs = Date.now() - fold.lastTurnStartAt
      else if (fold.lastTurnStartAt !== null && fold.lastTurnEndAt !== null) elapsedMs = fold.lastTurnEndAt - fold.lastTurnStartAt

      const title = foldSessionTitleOf(events)
      const readingState = reading.stateOf(sessionId)
      const detail = {
        id: sessionId,
        title,
        status,
        queued,
        pending: pending.pendingOf(sessionId),
        failure: failures.get(sessionId) ?? null,
        unread: readingState?.unread ?? null,
        unreadFailed: readingState?.unreadFailed ?? null,
        live,
        turn: fold.turn,
        step: fold.step,
        stepOpen: fold.stepOpen,
        elapsedMs,
        model: fold.model,
        cwd: typeof observation.header.cwd === 'string' ? observation.header.cwd : null,
        createdAt: observation.header.createdAt,
        cursor: observation.cursor,
        tokens: {
          usage: usage === null ? null : {
            uncachedInputTokens: usage.uncachedInputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
          },
          pressure: pressure === null ? null : {
            pressureTokens: pressure.pressureTokens ?? null,
            projectedTokens: pressure.projectedTokens ?? null,
            contextWindow: pressure.contextWindow ?? null,
          },
          byKind,
        },
        stats,
        lastUser: fold.lastUser,
        lastAssistant: fold.lastAssistant,
        generatedAt: Date.now(),
      }
      cacheSet(detailCache, sessionId, { at: Date.now(), detail }, DETAIL_CACHE_LIMIT)
      return detail
    } finally {
      releaseObservation(observation)
    }
  }

  return {
    /**
     * Build the dial's two session groups: `unread[]` (time-descending) and
     * `normal[]` (status-rank, then newest first). The two are mutually
     * exclusive and their union fills `sessionsShown` slots with the unread
     * group claiming slots first.
     *
     * Blank-session filtering runs before the split: a session that never
     * started a turn, never got a title and has no agent activity is corpus
     * noise the dial's 16 slots should not spend. All three conditions must
     * hold to hide one — a manually named empty session or one whose first
     * message is queued (the first `user/message` lands only after its
     * `turn/start`, so `blank` is still true) stays visible. A cold session
     * whose projection cache row is missing stays visible too: "unknown and
     * visible", the same policy the Web GUI list uses.
     * @returns `{ normal, unread, generatedAt }`.
     */
    async list() {
      const { normal, unread } = await buildListRows()
      return { normal, unread, generatedAt: Date.now() }
    },

    /**
     * Build one session's dial detail view (the `view=status` body).
     * @param sessionId - session id string.
     * @returns the detail projection, or undefined when the session is unknown.
     */
    detail(sessionId) {
      return detailOf(sessionId)
    },

    /**
     * The last assistant reply of one session, for `view=tail`.
     *
     * It reuses the detail fold — the same cached `lastAssistant` the status
     * view produces, already truncated to `detailTailChars` — so the tail can
     * never drift from the detail's last reply. A session with no assistant
     * reply yet (or a degraded one) answers `text: null`.
     * @param sessionId - session id string.
     * @returns `{ id, text }`, or undefined when the session is unknown.
     */
    async tail(sessionId) {
      const detail = await detailOf(sessionId)
      if (detail === undefined) return undefined
      return { id: sessionId, text: detail.lastAssistant?.text ?? null }
    },

    /**
     * Mark one session read, advancing the Host's global read position.
     * @param sessionId - session id string.
     * @returns `'marked'`, `'not-found'`, `'unavailable'` or `'unknown'`.
     */
    async markRead(sessionId) {
      return reading.markRead(sessionId)
    },

    /**
     * Release caches and listeners.
     */
    dispose() {
      offSessionEvent()
      offAgentDisposed()
      offSessionDisposed()
      offPending()
      titleCache.clear()
      detailCache.clear()
      failures.clear()
      turnEndTimes.clear()
      corpus.dispose()
    },
  }

  /**
   * The detail of a session whose log could not be hydrated: the live facts
   * the agent registry still knows, and nothing else.
   * @param sessionId - session id string.
   * @returns a degraded detail projection.
   */
  function degradedDetail(sessionId) {
    const agent = agents.get(sessionId)
    const live = agent !== undefined
    const queued = live ? agent.inbox.nextTurn.length : 0
    const status = deriveStatus(sessionId, agent, pending.statusOf(sessionId))
    const readingState = reading.stateOf(sessionId)
    return {
      id: sessionId,
      title: UNTITLED.zh,
      status,
      queued,
      pending: pending.pendingOf(sessionId),
      failure: failures.get(sessionId) ?? null,
      unread: readingState?.unread ?? null,
      unreadFailed: readingState?.unreadFailed ?? null,
      live,
      turn: 0,
      step: 0,
      stepOpen: false,
      elapsedMs: null,
      model: null,
      cwd: null,
      createdAt: 0,
      cursor: null,
      tokens: { usage: null, pressure: null, byKind: UNKNOWN_BY_KIND },
      stats: null,
      lastUser: null,
      lastAssistant: null,
      generatedAt: Date.now(),
      degraded: true,
    }
  }

  /**
   * Fold the title from a session's events without the async service.
   * @param events - session events.
   * @returns the title string.
   */
  function foldSessionTitleOf(events) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]
      if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title !== '') {
        return event.data.title
      }
    }
    return UNTITLED.zh
  }

  /**
   * Release one observation lease, whatever disposal face it exposes.
   * @param observation - the observation to release.
   */
  function releaseObservation(observation) {
    if (observation === undefined || observation === null) return
    const disposer = observation.dispose ?? observation[Symbol.dispose]
    if (typeof disposer === 'function') {
      try {
        disposer.call(observation)
      } catch (error) {
        logger.warn('dial-connector: observation release failed: %s', error?.message ?? error)
      }
    }
  }
}