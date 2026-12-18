/**
 * Pending human interactions of live sessions, and the bridge that lets a
 * paired dial answer them.
 *
 * DSH raises two blocking interactions while an agent is running:
 *
 * - `approval/request` — a tool asked a human for permission
 *   (`ctx.approval.request()`, `dsh-tools/src/pipeline.ts`).
 * - `user-questions/request` — a tool asked a human a question
 *   (`ctx.userQuestions.ask()`, `dsh-tool-ask-user/src/index.ts`).
 *
 * Both are Cordis **waterfalls**: a listener either answers (by returning a
 * value, which vetoes the rest of the chain) or delegates (by calling
 * `next()`). The Host's Web GUI answers through them remotely
 * (`dsh-client-ui-approval`, `dsh-client-ui-user-questions`).
 *
 * This plugin joins the same chains so a dial can answer too, and it does so
 * **in parallel**: the request is delegated down the chain (the GUI card still
 * appears) while the device is offered the same request. Whoever answers first
 * wins; the loser's card is withdrawn by the Host.
 *
 * Three facts shape the implementation:
 *
 * 1. A waterfall listener that neither answers nor delegates **vetoes** the
 *    chain (`cordis/src/events.ts`), so this service always ends up calling
 *    `next()` or returning a value.
 * 2. The chain's "nobody answered" signal differs per kind, and neither of
 *    them is an answer: an approval chain resolves `'unavailable'`
 *    (`dsh-user-approval/src/index.ts`), a question chain **rejects** with
 *    `NO_PROVIDER` (`dsh-user-questions/src/index.ts`). Both mean "no answerer
 *    took this request", so in both cases the device still gets its chance.
 * 3. Failing closed differs per kind too: an approval resolves `'unavailable'`,
 *    but a question must **reject** — an empty answer batch would look like a
 *    human who declined to say anything, and the model would take it as an
 *    answer.
 *
 * The plugin is a **forwarder, not an arbiter**: it may add a device answer to
 * a request, but it never changes what dsh does on its own, and it never
 * imposes a deadline of its own. The request stays governed by the delegated
 * chain — a still-open GUI card remains answerable, and dsh's native outcome
 * (its own wait, `NO_PROVIDER`, `'unavailable'`) is what settles it. No outcome
 * may be cut short by the plugin alone.
 *
 * Consequently the plugin owns **no timer at all**: a legacy
 * `ask_user_question` has no host-side deadline either
 * (`dsh-tool-ask-user/src/index.ts` declares no `timeoutMs`), so a request
 * nobody answers simply waits — exactly as it would without this plugin. The
 * dial keeps showing it until it is answered, the tool call is cancelled, or
 * the session ends.
 *
 * The device is correlated by a plugin-owned key (`entry.key`), because the
 * legacy question request carries no call id and the approval request carries
 * no approval id — neither is available to the answerer at request time.
 *
 * v0.10.0 — the device answer settles through the Host gateway, not through
 * this plugin. DSH 0.3 forwards these waterfalls to the owner event client
 * (`$events` stream); this service binds each forwarded waterfall frame to
 * its open entry by `eventId` (`bindForwarded`/`unbindForwarded`), and a
 * device answer is sent as a `$events/result` envelope through the gateway
 * client (`gateway.reply`). The gateway settling the event is what returns
 * the device answer from the delegated chain — there is **no** direct
 * `entry.resolve()` for device answers and **no** fallback to one when the
 * gateway is unavailable: an entry that was never bound to a forwarded event
 * answers with `'unavailable'` (routed to 503 by the route layer).
 */

import { randomUUID } from 'node:crypto'

/**
 * The approval outcomes a device may report. `'unavailable'` is deliberately
 * absent: it is the Host's fail-closed internal value, not something a caller
 * expresses.
 */
export const APPROVAL_OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled'])

/** The code the question chain rejects with when no answerer accepted. */
const NO_PROVIDER = 'NO_PROVIDER'

/**
 * One Host-shaped question failure.
 *
 * The Host restores a plain error into its own taxonomy by shape
 * (`restoreUserQuestionError`, `dsh-user-questions/src/index.ts`), so the
 * plugin does not have to depend on the Host package to fail closed.
 * @param message - human-readable reason.
 * @param code - the Host's stable error code.
 * @returns the error to throw.
 */
function questionFailure(message, code) {
  const error = new Error(message)
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

/**
 * The canonical projection of one question batch.
 *
 * Both sides of a forwarded question match must canonicalize identically:
 * the entry's fingerprint and the gateway frame's `request.questions`
 * (already stripped of `agent`/`signal` by the Host, but possibly carrying
 * extra fields such as intent or detail). Mapping to exactly the fields the
 * device sees keeps the fingerprint stable across extra Host fields.
 * @param questions - the raw question batch.
 * @returns the canonical projection.
 */
function canonicalQuestions(questions) {
  return (Array.isArray(questions) ? questions : []).map((question) => ({
    id: String(question?.id ?? ''),
    question: typeof question?.question === 'string' ? question.question : '',
    ...(typeof question?.header === 'string' ? { header: question.header } : {}),
    ...(Array.isArray(question?.options)
      ? {
          options: question.options.map((option) => ({
            label: typeof option?.label === 'string' ? option.label : '',
            ...(typeof option?.description === 'string' ? { description: option.description } : {}),
          })),
        }
      : {}),
    ...(question?.multiSelect === true ? { multiSelect: true } : {}),
  }))
}

/**
 * A settled outcome: either a value to resolve with, or an error to reject.
 * @param outcome - `{ resolve }` or `{ reject }`.
 * @returns the outcome.
 */
function resolution(value) {
  return { resolve: value }
}

/**
 * A settled outcome that rejects.
 * @param error - the error to reject with.
 * @returns the outcome.
 */
function rejection(error) {
  return { reject: error }
}

/**
 * The failure policy of one interaction kind.
 *
 * These policies settle a wait only when the wait itself must end without an
 * answer: `abort` is a cancelled tool call, `unload` is a plugin unload
 * (`dispose()`), and `chainError` is a failure of the delegated chain. The
 * plugin imposes no deadline of its own, so there is no timeout policy.
 */
const APPROVAL_POLICY = {
  unload: () => resolution('unavailable'),
  abort: () => resolution('unavailable'),
  chainError: () => resolution('unavailable'),
}

const QUESTION_POLICY = {
  unload: () => rejection(questionFailure(
    'the plugin unloaded before the user answered',
    'ASK_ABORTED',
  )),
  abort: () => rejection(questionFailure(
    'ask_user_question was aborted before the user answered',
    'ASK_ABORTED',
  )),
  chainError: (error) => rejection(error),
}

/**
 * Create the pending-interaction service.
 * @param ctx - plugin context for events, timers and logging.
 * @param deps - `{ sessions, logger, gateway? }`; the gateway is the owner
 *   event client device answers are settled through (settable later via
 *   `setGateway`).
 * @returns the pending service API.
 */
export function createPendingService(ctx, deps) {
  const { logger } = deps
  /** The owner event client device answers are settled through; may be set later. */
  let gateway = deps.gateway

  /** sessionId → the open interactions of that session, oldest first. */
  const pending = new Map()
  /** sessionId → the key of the interaction that was just settled there. */
  const settled = new Map()
  /** Listeners notified whenever the pending set of a session changes. */
  const listeners = new Set()

  /**
   * Announce that one session's pending interaction changed.
   * @param sessionId - the affected session.
   */
  function publish(sessionId) {
    const entry = firstEntry(sessionId)
    for (const listener of [...listeners]) {
      try {
        listener(sessionId, entry === undefined ? null : project(entry))
      } catch (error) {
        logger.warn('dial-connector: pending listener failed: %s', error?.message ?? error)
      }
    }
  }

  /**
   * The oldest open interaction of one session.
   * @param sessionId - session id.
   * @returns the entry, or undefined.
   */
  function firstEntry(sessionId) {
    return pending.get(sessionId)?.[0]
  }

  /**
   * Project one entry into the device-facing shape.
   * @param entry - the pending entry.
   * @returns the pending facts.
   */
  function project(entry) {
    return {
      key: entry.key,
      kind: entry.kind,
      callId: entry.callId,
      ...(entry.tool === undefined ? {} : { tool: entry.tool }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.questions === undefined ? {} : { questions: entry.questions }),
    }
  }

  /**
   * Whether one session is a root session the dial may answer for.
   *
   * A subagent or a side conversation belongs to another owner; taking over
   * its waterfall would block a run the dial never shows.
   * @param agent - the live agent that raised the request.
   * @returns true for an ordinary top-level session.
   */
  function isRootAgent(agent) {
    const origin = agent?.session?.header?.origin
    return origin === undefined
  }

  /**
   * Open one pending entry and publish it.
   *
   * A session may hold more than one interaction: independent tools can run
   * concurrently, so two approvals can be pending at once. The dial sees them
   * one at a time, oldest first.
   * @param spec - the pending facts.
   * @returns the entry, whose `resolve` settles the waterfall.
   */
  function open(spec) {
    const entry = {
      key: randomUUID(),
      kind: spec.kind,
      sessionId: spec.sessionId,
      callId: spec.callId,
      tool: spec.tool,
      reason: spec.reason,
      questions: spec.questions,
      signal: spec.signal,
      policy: spec.policy,
      resolve: () => {},
      fail: () => {},
      closed: false,
      // The gateway event this entry is bound to; undefined until a forwarded
      // waterfall frame names it. A device answer needs it: without it the
      // answer has nowhere to settle and reports 'unavailable'.
      eventId: undefined,
      // Whether a device answer was accepted for this entry (bookkeeping for
      // the reply path; the waterfall itself settles through the gateway).
      deviceAnswered: false,
      // Stable JSON projection of the questions, used only to match a
      // forwarded question frame that carries no call id back to this entry.
      fingerprint: spec.questions === undefined ? undefined : JSON.stringify(canonicalQuestions(spec.questions)),
    }
    const entries = pending.get(spec.sessionId) ?? []
    entries.push(entry)
    pending.set(spec.sessionId, entries)
    settled.delete(spec.sessionId)
    publish(spec.sessionId)
    return entry
  }

  /**
   * Close one pending entry and announce the change.
   * @param entry - the entry to close.
   */
  function close(entry) {
    if (entry.closed) return
    entry.closed = true
    // The gateway event binding dies with the entry: a cancel frame for it
    // must not resurrect anything, and a retry of its key must not settle it.
    entry.eventId = undefined
    const entries = pending.get(entry.sessionId)
    if (entries !== undefined) {
      const index = entries.indexOf(entry)
      if (index >= 0) entries.splice(index, 1)
      if (entries.length === 0) pending.delete(entry.sessionId)
    }
    // The key of a settled interaction is kept so that a device which retries
    // a lost answer learns that the request was already decided, instead of
    // being told that it never existed.
    settled.set(entry.sessionId, { key: entry.key, kind: entry.kind })
    publish(entry.sessionId)
  }

  /**
   * Whether one forwarded gateway frame describes the same request as one
   * open entry.
   *
   * Identity prefers the call id: when both sides carry a non-empty one they
   * must be equal (a mismatch is **not** retried against the weaker rule, or
   * two concurrent same-tool approvals could swap). Otherwise approvals fall
   * back to tool + reason and questions to the canonical question
   * fingerprint.
   * @param kind - the interaction kind.
   * @param entry - the pending entry.
   * @param request - the forwarded request projection (no agent/signal).
   * @returns true when the frame may bind to the entry.
   */
  function matchesForwarded(kind, entry, request) {
    if (kind === 'approval') {
      const frameCallId = request.callId
      if (
        typeof entry.callId === 'string' && entry.callId.length > 0 &&
        typeof frameCallId === 'string' && frameCallId.length > 0
      ) {
        return entry.callId === frameCallId
      }
      return request.toolName === entry.tool && request.reason === entry.reason
    }
    const frameCallId = request.wait?.callId
    if (
      typeof entry.callId === 'string' && entry.callId.length > 0 &&
      typeof frameCallId === 'string' && frameCallId.length > 0
    ) {
      return entry.callId === frameCallId
    }
    return JSON.stringify(canonicalQuestions(request.questions)) === entry.fingerprint
  }

  /**
   * Bind one forwarded gateway frame to the pending entry it names.
   *
   * Only `waterfall` frames of the two forwarded events bind; `cancel`
   * frames unbind their `eventId`; `disconnected` and anything else are
   * ignored (the gateway client owns stream lifecycle, this service owns the
   * entry bindings). Candidates are the open, not-yet-bound entries of the
   * frame's session in pending order; the first match binds. No match is
   * logged and **never guessed** — a wrong binding would route one device's
   * answer onto another request.
   * @param frame - the gateway frame (`waterfall` / `cancel` / `disconnected`).
   */
  function bindForwarded(frame) {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'cancel') {
      unbindForwarded(frame.eventId)
      return
    }
    if (frame.type !== 'waterfall') return
    if (typeof frame.eventId !== 'string' || frame.eventId.length === 0) return
    if (typeof frame.agentId !== 'string' || frame.agentId.length === 0) return
    const kind = frame.event === 'approval/request'
      ? 'approval'
      : frame.event === 'user-questions/request' ? 'question' : undefined
    if (kind === undefined) {
      logger.warn('dial-connector: gateway frame names an unforwarded event; ignored')
      return
    }
    const request = frame.request !== null && typeof frame.request === 'object' ? frame.request : {}
    const entry = (pending.get(frame.agentId) ?? []).find(
      (candidate) =>
        candidate.kind === kind &&
        !candidate.closed &&
        candidate.eventId === undefined &&
        matchesForwarded(kind, candidate, request),
    )
    if (entry === undefined) {
      logger.warn(
        'dial-connector: no open %s of session %s matches forwarded event %s; not guessed',
        kind, frame.agentId, frame.eventId,
      )
      return
    }
    entry.eventId = frame.eventId
  }

  /**
   * Clear the eventId bound to one gateway event (a `cancel` frame: the
   * request was settled elsewhere or cancelled, so a device answer must not
   * claim it any more).
   * @param eventId - the cancelled event id.
   */
  function unbindForwarded(eventId) {
    if (typeof eventId !== 'string' || eventId.length === 0) return
    for (const entries of pending.values()) {
      for (const entry of entries) {
        if (entry.eventId === eventId) entry.eventId = undefined
      }
    }
  }

  /**
   * Wait for the first answer: the device's, or the chain's.
   *
   * The chain is delegated immediately, so the Web GUI shows its card at once.
   * A chain that nobody answered — `'unavailable'` for an approval, a
   * `NO_PROVIDER` rejection for a question — is not a decision, so the device
   * still may. The plugin imposes no deadline: whoever answers first settles
   * the request, and a chain answer still settles it after the device side
   * has been withdrawn.
   * @param entry - the pending entry.
   * @param next - the chain's continuation.
   * @returns the settled value.
   */
  function awaitAnswer(entry, next) {
    return new Promise((resolve, reject) => {
      let settledAlready = false
      /**
       * Release the resources this wait owns.
       */
      const cleanup = () => {
        if (entry.signal !== undefined) entry.signal.removeEventListener('abort', onAbort)
      }
      /**
       * Settle the wait with a value.
       * @param value - the answer that won.
       */
      const finish = (value) => {
        if (settledAlready) return
        settledAlready = true
        cleanup()
        resolve(value)
      }
      /**
       * Settle the wait with a failure.
       * @param error - the failure.
       */
      const fail = (error) => {
        if (settledAlready) return
        settledAlready = true
        cleanup()
        reject(error)
      }
      /**
       * Apply one failure policy.
       * @param outcome - `{ resolve }` or `{ reject }`.
       */
      const apply = (outcome) => {
        if ('reject' in outcome) fail(outcome.reject)
        else finish(outcome.resolve)
      }
      /**
       * The tool call was cancelled while the request was open.
       */
      const onAbort = () => apply(entry.policy.abort())

      entry.resolve = finish
      entry.fail = fail

      const delegated = Promise.resolve().then(() => next())
      delegated.then((value) => {
        // 'unavailable' is the approval chain's fail-closed default: nobody
        // answered, so the device still may.
        if (value === 'unavailable') return
        finish(value)
      }, (error) => {
        // A question chain rejects with NO_PROVIDER when no answerer took the
        // request. That is not a decision either.
        if (error?.code === NO_PROVIDER) return
        apply(entry.policy.chainError(error))
      })

      if (entry.signal !== undefined) {
        if (entry.signal.aborted) onAbort()
        else entry.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Handle one approval request.
   * @param req - the approval request event.
   * @param next - the chain's continuation.
   * @returns the approval outcome.
   */
  async function handleApproval(req, next) {
    const agent = req?.agent
    if (agent === undefined || !isRootAgent(agent)) return next()
    const sessionId = agent.id
    const entry = open({
      kind: 'approval',
      sessionId,
      callId: req.callId,
      tool: req.toolName,
      reason: req.reason,
      signal: req.signal,
      policy: APPROVAL_POLICY,
    })
    try {
      return await awaitAnswer(entry, next)
    } finally {
      close(entry)
    }
  }

  /**
   * Handle one question request.
   * @param req - the question request event.
   * @param next - the chain's continuation.
   * @returns the question answer.
   */
  async function handleQuestion(req, next) {
    const agent = req?.agent
    if (agent === undefined || !isRootAgent(agent)) return next()
    const sessionId = agent.id
    const entry = open({
      kind: 'question',
      sessionId,
      callId: req.wait?.callId,
      questions: canonicalQuestions(req.questions),
      signal: req.signal,
      policy: QUESTION_POLICY,
    })
    try {
      return await awaitAnswer(entry, next)
    } finally {
      close(entry)
    }
  }

  /**
   * Validate one device answer batch against the pending questions.
   *
   * The batch must name every pending question exactly once, the same contract
   * the Host's own `ctx.userQuestions.answer()` enforces, so the tool receives
   * a well-formed answer set.
   * @param entry - the pending entry.
   * @param answers - the submitted batch.
   * @returns the normalized batch, or undefined when it does not match.
   */
  function normalizeAnswers(entry, answers) {
    if (!Array.isArray(answers)) return undefined
    const expected = new Set((entry.questions ?? []).map((question) => question.id))
    if (expected.size === 0 || answers.length !== expected.size) return undefined
    const seen = new Set()
    const normalized = []
    for (const answer of answers) {
      if (answer === null || typeof answer !== 'object') return undefined
      const id = answer.id
      if (typeof id !== 'string' || !expected.has(id) || seen.has(id)) return undefined
      if (!Array.isArray(answer.selected) || !answer.selected.every((item) => typeof item === 'string')) return undefined
      if (answer.custom !== undefined && typeof answer.custom !== 'string') return undefined
      seen.add(id)
      normalized.push({
        id,
        selected: [...answer.selected],
        ...(answer.custom === undefined ? {} : { custom: answer.custom }),
      })
    }
    if (seen.size !== expected.size) return undefined
    return { answers: normalized }
  }

  /**
   * Find the open interaction of one session that a device key names.
   * @param sessionId - session id.
   * @param kind - the expected interaction kind.
   * @param key - the pending key the device was given.
   * @returns the entry, or undefined.
   */
  function findEntry(sessionId, kind, key) {
    return pending.get(sessionId)?.find((entry) => entry.kind === kind && entry.key === key)
  }

  /**
   * Whether one key names an interaction that was already settled in a session.
   *
   * A device that lost the answer of a decided request retries it; the settled
   * key tells it that the request existed and was decided, which a plain
   * "not found" would not.
   * @param sessionId - session id.
   * @param kind - the expected interaction kind.
   * @param key - the pending key the device was given.
   * @returns true when the key names a settled interaction.
   */
  function wasSettled(sessionId, kind, key) {
    const entry = settled.get(sessionId)
    return entry !== undefined && entry.kind === kind && entry.key === key
  }

  const disposers = [
    // `prepend` puts the dial ahead of the Web GUI's remote forwarder, so the
    // dial can still delegate to it; `global` makes the listener see every
    // agent regardless of the scope filter.
    ctx.on('approval/request', handleApproval, { prepend: true, global: true }),
    ctx.on('user-questions/request', handleQuestion, { prepend: true, global: true }),
  ]

  return {
    /**
     * Set the owner event client device answers are settled through.
     * @param client - the gateway client (`{ reply }`); the pending service
     *   never disposes it — the plugin entry owns its lifecycle.
     */
    setGateway(client) {
      gateway = client
    },

    /**
     * Bind one forwarded gateway frame to its pending entry (see
     * `bindForwarded`); `cancel` frames unbind, `disconnected` is ignored.
     * @param frame - the gateway frame.
     */
    bindForwarded(frame) {
      bindForwarded(frame)
    },

    /**
     * Clear one event binding (see `unbindForwarded`).
     * @param eventId - the cancelled event id.
     */
    unbindForwarded(eventId) {
      unbindForwarded(eventId)
    },

    /**
     * The pending interaction kind of one session.
     * @param sessionId - session id.
     * @returns `'question'`, `'approval'`, or null.
     */
    statusOf(sessionId) {
      return firstEntry(sessionId)?.kind ?? null
    },

    /**
     * The pending interaction of one session, projected for the device.
     * @param sessionId - session id.
     * @returns the pending facts, or null.
     */
    pendingOf(sessionId) {
      const entry = firstEntry(sessionId)
      return entry === undefined ? null : project(entry)
    },

    /**
     * Apply one device answer to a pending question.
     *
     * The answer settles through the gateway's `$events/result` envelope;
     * the delegated chain then returns it. There is no direct resolve and no
     * fallback to one: an entry that was never bound to a forwarded event
     * (or a gateway that refuses the envelope) answers `'unavailable'`.
     * @param sessionId - session id.
     * @param key - the pending key the device was given.
     * @param answers - the submitted batch.
     * @returns `'answered'`, `'not-found'`, `'invalid'`, `'closed'` or
     *   `'unavailable'`.
     */
    async answerQuestion(sessionId, key, answers) {
      const entry = findEntry(sessionId, 'question', key)
      if (entry === undefined) {
        return wasSettled(sessionId, 'question', key) ? 'closed' : 'not-found'
      }
      const normalized = normalizeAnswers(entry, answers)
      if (normalized === undefined) return 'invalid'
      if (gateway === undefined || entry.eventId === undefined) return 'unavailable'
      const ok = await gateway.reply(entry.eventId, { kind: 'result', value: normalized })
      if (!ok) return 'unavailable'
      entry.deviceAnswered = true
      return 'answered'
    },

    /**
     * Apply one device decision to a pending approval.
     *
     * Settles through the gateway's `$events/result` envelope exactly like
     * `answerQuestion`; there is no direct resolve and no fallback.
     * @param sessionId - session id.
     * @param key - the pending key the device was given.
     * @param outcome - the approval outcome.
     * @returns `'answered'`, `'not-found'`, `'invalid'`, `'closed'` or
     *   `'unavailable'`.
     */
    async answerApproval(sessionId, key, outcome) {
      const entry = findEntry(sessionId, 'approval', key)
      if (entry === undefined) {
        return wasSettled(sessionId, 'approval', key) ? 'closed' : 'not-found'
      }
      if (!APPROVAL_OUTCOMES.includes(outcome)) return 'invalid'
      if (gateway === undefined || entry.eventId === undefined) return 'unavailable'
      const ok = await gateway.reply(entry.eventId, { kind: 'result', value: outcome })
      if (!ok) return 'unavailable'
      entry.deviceAnswered = true
      return 'answered'
    },

    /**
     * The single device-reply entry point: `POST /sessions/<id>` carries a
     * `kind`, and this dispatches to the matching answerer. Keeping the
     * dispatch here — instead of one route handler per kind — means the route
     * layer only ever maps a result onto a status, and an unknown `kind` is a
     * plain `invalid` rather than a missing branch.
     *
     * Async because the answer settles through the gateway's async
     * `$events/result` envelope.
     * @param sessionId - session id.
     * @param kind - `'question'` or `'approval'`.
     * @param key - the pending key the device was given.
     * @param payload - `{ answers }` for a question, `{ outcome }` for an
     *   approval.
     * @returns `'answered'`, `'not-found'`, `'invalid'`, `'closed'` or
     *   `'unavailable'`.
     */
    async reply(sessionId, kind, key, payload) {
      if (kind === 'question') return this.answerQuestion(sessionId, key, payload?.answers)
      if (kind === 'approval') return this.answerApproval(sessionId, key, payload?.outcome)
      return 'invalid'
    },

    /**
     * Subscribe to pending-set changes.
     * @param listener - called with `(sessionId, pendingOrNull)`.
     * @returns the disposer.
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /**
     * Release every listener and pending entry.
     *
     * An open interaction is failed closed on the way out, so the tool call
     * waiting on it does not hang until the Host aborts it.
     *
     * The gateway is **not** disposed here: the plugin entry owns its
     * lifecycle (it is disposed before this service on teardown).
     */
    dispose() {
      for (const off of disposers) off()
      for (const entries of [...pending.values()]) {
        for (const entry of [...entries]) {
          const outcome = entry.policy.unload()
          if ('reject' in outcome) entry.fail(outcome.reject)
          else entry.resolve(outcome.resolve)
          close(entry)
        }
      }
      pending.clear()
      settled.clear()
      listeners.clear()
    },
  }
}
