/**
 * 进程内 owner gateway client：dial 待答交互的宿主侧 transport。
 *
 * DSH 0.3 把审批/提问这类瀑布流事件收拢到 Gateway 的 `$events` 流：
 * owner Peer 打开 `$events` 流收到 `ready` 帧（绑定 clientId）后，
 * 后续 `waterfall` 帧携带待答事件，客户端用 `$events/result` 信封结算，
 * Gateway 据此恢复 Host 侧瀑布流的 `next()`，浏览器投递收到 `cancel`。
 *
 * 本模块只做 transport，不做裁决：
 * - 帧到 pending entry 的绑定/解绑由调用方（pending 服务）在 onFrame 里完成；
 * - 只转发 `approval/request` 与 `user-questions/request` 两种 waterfall，
 *   `emit` 与未知帧一律忽略；
 * - 流与结算信封必须用**同一个** owner Peer，clientId 只来自该流的 ready 帧；
 * - 流断开后丢弃旧 clientId，用 `ctx.timeout` 指数退避（1s→2s→4s→…→30s）
 *   重开，复用同一 Peer；全程不使用裸定时器；
 * - 日志不打印 outcome 明文与 pending key，避免泄漏用户内容。
 */

import { randomUUID } from 'node:crypto'

/** 允许转发的 waterfall 事件名；其余事件忽略并 warn。 */
const FORWARDED_EVENTS = new Set(['approval/request', 'user-questions/request'])

/**
 * 进程内 gateway 的固定地址。共享 fetch handler 按 URL 路径路由，
 * 这里不会发生真实网络连接，域名只是 Request 的合法载体。
 */
const GATEWAY_ORIGIN = 'http://dial-gateway.local'

/** 重连退避的起始/封顶延迟（毫秒）。 */
const RETRY_INITIAL_MS = 1000
const RETRY_MAX_MS = 30000

/**
 * 创建进程内 owner gateway client。
 *
 * owner Peer、`$events` 流与 `$events/result` 信封共享同一生命周期：
 * `dispose()` 幂等，取消重连退避并 abort 流；流断开自动退避重连。
 *
 * @param ctx - 插件上下文；需要 connection.createPeer、
 *   connection.createSharedFetchHandler、typertGateway.wireStream.open
 *   与 `std:timer` 服务（ctx.timeout）。ctx.effect 仅用于可选的生命周期挂接。
 * @param options - `{ logger, onFrame }`；onFrame 接收
 *   `{type:'waterfall',event,eventId,agentId,request}`、`{type:'cancel',eventId}`
 *   与断流时的 `{type:'disconnected'}`。
 * @returns `{ ready, reply, setOnFrame, dispose }`。
 */
export function createGatewayClient(ctx, options) {
  const logger = options?.logger ?? { info() {}, warn() {}, error() {} }
  let onFrame = typeof options?.onFrame === 'function' ? options.onFrame : () => {}

  // 同一个 owner Peer：`$events` 流与 `$events/result` 都用它，
  // 换 Peer 或换 clientId 会被 Gateway 拒绝。
  const peer = ctx.connection.createPeer({
    principal: { kind: 'owner' },
    interactions: 'answer',
  })
  const handler = ctx.connection.createSharedFetchHandler('/api')

  /** 当前流代际绑定的 clientId；断流后清空，旧值一律作废。 */
  let clientId
  /** 是否已 dispose（dispose 幂等）。 */
  let disposed = false
  /** 重连退避的取消器（ctx.timeout 的返回值）；不是裸定时器。 */
  let retryTimer
  /** 当前退避延迟；收到有效 ready 帧后复位。 */
  let retryDelayMs = RETRY_INITIAL_MS
  /** 流与结算的生命周期信号；dispose 时 abort。 */
  const controller = new AbortController()

  let resolveReady
  /**
   * 第一个有效 ready 帧到达后 resolve。只 resolve、不 reject：
   * 重连会一直进行，调用方 `.catch()` 只是保险，不会产生未处理拒绝。
   */
  const ready = new Promise((resolve) => {
    resolveReady = resolve
  })

  /**
   * 立即结束的上行流：`$events` 是纯下行流，Gateway 对
   * gateway 自有端点会立即丢弃上行项。
   * @returns 一个立即结束的 async generator。
   */
  async function* emptyUplink() {}

  /**
   * 判断首帧是否为有效的 ready 帧（clientId 必须是非空字符串）。
   * @param frame - 流帧。
   * @returns 是否有效。
   */
  function isReadyFrame(frame) {
    return (
      frame !== null &&
      typeof frame === 'object' &&
      frame.type === 'ready' &&
      typeof frame.clientId === 'string' &&
      frame.clientId.length > 0
    )
  }

  /**
   * 把一帧安全地转给 onFrame；onFrame 抛错不能拖垮流循环。
   * @param frame - 已校验的转发帧。
   */
  function emit(frame) {
    try {
      onFrame(frame)
    } catch (error) {
      logger.warn('dial-connector: gateway onFrame failed: %s', error?.message ?? error)
    }
  }

  /**
   * 分发一条流帧：waterfall/cancel 校验后转发；emit 与未知帧忽略。
   * @param frame - 流帧。
   */
  function handleFrame(frame) {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'waterfall') {
      if (
        typeof frame.eventId !== 'string' ||
        frame.eventId.length === 0 ||
        typeof frame.agentId !== 'string' ||
        frame.agentId.length === 0
      ) {
        logger.warn('dial-connector: gateway waterfall frame is missing eventId/agentId; ignored')
        return
      }
      if (!FORWARDED_EVENTS.has(frame.event)) {
        logger.warn('dial-connector: gateway waterfall event is not forwarded; ignored')
        return
      }
      emit({
        type: 'waterfall',
        event: frame.event,
        eventId: frame.eventId,
        agentId: frame.agentId,
        request: frame.request,
      })
      return
    }
    if (frame.type === 'cancel') {
      if (typeof frame.eventId !== 'string' || frame.eventId.length === 0) {
        logger.warn('dial-connector: gateway cancel frame is missing eventId; ignored')
        return
      }
      emit({ type: 'cancel', eventId: frame.eventId })
    }
    // emit 帧与其他帧按协议忽略。
  }

  /**
   * 打开并消费一代 `$events` 流。首帧必须是带 clientId 的 ready 帧，
   * 否则抛错交给重连。流正常结束同样视为断流（除非已 dispose）。
   */
  async function openGeneration() {
    const stream = await ctx.typertGateway.wireStream.open(
      '$events',
      { args: {} },
      emptyUplink(),
      peer,
      controller.signal,
    )
    let opening = true
    for await (const frame of stream) {
      if (disposed) return
      if (opening) {
        opening = false
        if (!isReadyFrame(frame)) {
          throw new Error('gateway: the $events stream must begin with a ready frame carrying a clientId')
        }
        clientId = frame.clientId
        retryDelayMs = RETRY_INITIAL_MS
        resolveReady()
        continue
      }
      handleFrame(frame)
    }
    if (!disposed) handleStreamLost()
  }

  /**
   * 断流处理：丢弃旧 clientId、通知调用方、安排退避重连。
   */
  function handleStreamLost() {
    if (disposed) return
    clientId = undefined
    emit({ type: 'disconnected' })
    scheduleRetry()
  }

  /**
   * 用宿主的 ctx.timeout 安排指数退避重连（1s→2s→4s→…→封顶 30s）。
   * 退避由宿主 `std:timer` 服务拥有，随插件卸载回收；回调自己兜错。
   */
  function scheduleRetry() {
    if (disposed || retryTimer !== undefined) return
    const delay = retryDelayMs
    retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS)
    try {
      retryTimer = ctx.timeout(() => {
        retryTimer = undefined
        try {
          start()
        } catch (error) {
          logger.warn('dial-connector: gateway retry failed: %s', error?.message ?? error)
        }
      }, delay)
    } catch (error) {
      logger.warn('dial-connector: gateway retry scheduling failed: %s', error?.message ?? error)
    }
  }

  /**
   * 启动一代流；失败（含打开失败）统一进入断流退避。
   */
  function start() {
    if (disposed) return
    openGeneration().catch((error) => {
      if (disposed) return
      logger.warn('dial-connector: gateway stream failed: %s', error?.message ?? error)
      handleStreamLost()
    })
  }

  /**
   * 用 `$events/result` 信封结算一个待答事件。
   *
   * 信封为 `{ type:'client-request', rpcId, method:'$events/result',
   * payload:{ args:{ clientId, eventId, outcome } } }`，经共享 fetch
   * handler 以同一 owner Peer 发出。日志只记录失败本身，不打印
   * outcome 明文，避免泄漏用户内容。
   *
   * @param eventId - waterfall 帧携带的 eventId。
   * @param outcome - `{ kind: 'result', value }`，原样放入信封。
   * @returns 仅当响应 2xx 且 `result.ok === true` 时为 true；
   *   未持有 clientId / 异常 / 其他一律 false。
   */
  async function reply(eventId, outcome) {
    if (disposed) return false
    const id = clientId
    if (id === undefined) return false
    if (typeof eventId !== 'string' || eventId.length === 0) return false
    const envelope = {
      type: 'client-request',
      rpcId: randomUUID(),
      method: '$events/result',
      payload: { args: { clientId: id, eventId, outcome } },
    }
    try {
      const request = new Request(`${GATEWAY_ORIGIN}/api/$events/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
      })
      const response = await handler.fetch(request, peer)
      if (response?.ok !== true) return false
      const data = await response.json()
      return data?.result?.ok === true
    } catch (error) {
      logger.warn('dial-connector: gateway result failed: %s', error?.message ?? error)
      return false
    }
  }

  /**
   * 释放：幂等。取消重连退避、abort 流；之后不再重开、不再结算。
   */
  function dispose() {
    if (disposed) return
    disposed = true
    if (retryTimer !== undefined) {
      const cancel = retryTimer
      retryTimer = undefined
      try {
        cancel()
      } catch (error) {
        logger.warn('dial-connector: gateway retry cancel failed: %s', error?.message ?? error)
      }
    }
    controller.abort()
  }

  // 宿主提供 effect 时把 dispose 挂到插件生命周期；不作为硬依赖。
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose)
    } catch (error) {
      logger.warn('dial-connector: gateway effect registration failed: %s', error?.message ?? error)
    }
  }

  start()

  return {
    ready,
    reply,
    /**
     * 替换帧回调（如 pending 服务晚于本客户端创建）。
     * @param fn - 新的 onFrame 回调；非函数忽略。
     */
    setOnFrame(fn) {
      if (typeof fn === 'function') onFrame = fn
    },
    dispose,
  }
}
