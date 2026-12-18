/**
 * dsh-dial-connector, browser half: the **Dial connector** section of the
 * Harness Settings panel.
 *
 * The section is the plugin's only management surface: it lists the pairing
 * requests waiting for approval, the paired devices, and the dials discovered
 * on the LAN, and it drives every owner action through the Host's `/dial` RPC
 * channel. A paired device holds a `device` principal, and the Host refuses
 * that principal on this channel, so the console is owner-only by construction.
 *
 * The file is a classic script: the browser loads it as one bundle and calls
 * `window.__ModuleLoader__.load`, whose factory receives the module table's
 * `require`. React and the slot registry come from that table.
 */
window.__ModuleLoader__.load({
  id: 'dsh-dial-connector',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** Namespace of this section's copy in the Client locale service. */
    const NS = 'settings.dialConnector'

    /** Logical RPC channel the Host serves the console on. */
    const CHANNEL = '/dial'

    /** How often the section refreshes while it is open. */
    const REFRESH_MS = 2000

    /** Section copy, in the two baseline locales of the Harness. */
    const DICTIONARIES = {
      en: {
        'nav': 'Dial connector',
        'title': 'Dial devices',
        'description': 'Pair a dial device with this Host over the LAN, and manage the devices already paired.',
        'pendingTitle': 'Pairing requests',
        'pendingEmpty': 'No device is waiting to pair. Hold the knob on the dial to enter pairing mode.',
        'devicesTitle': 'Paired devices',
        'devicesEmpty': 'No device is paired yet.',
        'discoveredTitle': 'Dials discovered on the LAN',
        'discoveredEmpty': 'No dial in pairing mode was discovered.',
        'codePlaceholder': 'Enter the 6-digit code',
        'approveByCode': 'Approve by code',
        'approve': 'Approve',
        'deny': 'Deny',
        'revoke': 'Revoke',
        'invite': 'Invite to pair',
        'paired': 'Paired',
        'rePair': 'Re-pair',
        'unknownAddress': 'unknown address',
        'expired': 'expired',
        'pairedAt': 'paired',
        'lastSeen': 'last seen',
        'port': 'port',
        'code': 'code',
        'remaining': 'remaining',
        'readFailed': 'Could not read the console state: ',
        'actionFailed': 'The action failed: ',
        'approveFailed': 'The approval failed: ',
        'inviteFailed': 'The invite failed: ',
        'codeHint': 'Enter the 6-digit pairing code',
        'revokeConfirm': 'Revoke device {id}? It will no longer be able to connect.',
        'meta': 'protocol v{proto} · plugin v{version} · discovery port {discovery} · Host {origin}',
        'discoveryOff': 'off',
      },
      zh: {
        'nav': 'Dial 连接器',
        'title': 'Dial 桌面设备',
        'description': '通过局域网把 Dial 桌面设备与本 Host 配对，并管理已配对的设备。',
        'pendingTitle': '待配对请求',
        'pendingEmpty': '当前没有待配对的设备。在 Dial 上长按旋钮进入配对模式。',
        'devicesTitle': '已配对设备',
        'devicesEmpty': '还没有已配对的设备。',
        'discoveredTitle': '局域网中发现的 Dial',
        'discoveredEmpty': '没有发现处于配对模式的 Dial。',
        'codePlaceholder': '输入 6 位码',
        'approveByCode': '按配对码批准',
        'approve': '批准',
        'deny': '拒绝',
        'revoke': '撤销',
        'invite': '邀请配对',
        'paired': '已配对',
        'rePair': '重新配对',
        'unknownAddress': '未知地址',
        'expired': '已过期',
        'pairedAt': '配对于',
        'lastSeen': '最近活跃',
        'port': '端口',
        'code': '配对码',
        'remaining': '剩余',
        'readFailed': '读取控制台状态失败：',
        'actionFailed': '操作失败：',
        'approveFailed': '批准失败：',
        'inviteFailed': '邀请失败：',
        'codeHint': '请输入 6 位配对码',
        'revokeConfirm': '撤销设备 {id}？该设备将无法再连接。',
        'meta': '协议 v{proto} · 插件 v{version} · 发现端口 {discovery} · Host {origin}',
        'discoveryOff': '关闭',
      },
    }

    /**
     * One console call over the Host's RPC channel.
     * @param ctx - the Client context.
     * @param endpoint - the console endpoint.
     * @param payload - the endpoint's request payload.
     * @returns the endpoint's value.
     * @throws when the Host refuses the call.
     */
    async function call(ctx, endpoint, payload) {
      const result = await ctx.connection.rpc.call(CHANNEL, endpoint, payload ?? {})
      if (!result.ok) throw new Error(result.error?.message ?? 'the Host refused the call')
      return result.value
    }

    /**
     * The console operations the section drives, bound to the Client context
     * once at registration so the component never holds a context.
     * @param ctx - the Client context.
     * @returns the operations face.
     */
    function createOperations(ctx) {
      return {
        /**
         * Read the console state.
         * @returns the console summary.
         */
        summary: () => call(ctx, 'summary', {}),
        /**
         * Approve one pairing request.
         * @param ticketId - the request's id.
         * @returns the approved request.
         */
        approve: (ticketId) => call(ctx, 'approve', { ticketId }),
        /**
         * Deny one pairing request.
         * @param ticketId - the request's id.
         * @returns the denied request.
         */
        deny: (ticketId) => call(ctx, 'deny', { ticketId }),
        /**
         * Approve the request that shows one code.
         * @param code - the six-digit code.
         * @returns the approved request.
         */
        approveByCode: (code) => call(ctx, 'approveByCode', { code }),
        /**
         * Revoke one paired device.
         * @param deviceId - the device id.
         * @returns the revocation result.
         */
        revoke: (deviceId) => call(ctx, 'revoke', { deviceId }),
        /**
         * Invite one discovered dial into pairing mode.
         * @param ip - the dial's address.
         * @param port - the dial's discovery port.
         * @returns the invite result.
         */
        invite: (ip, port) => call(ctx, 'invite', { ip, port }),
      }
    }

    /**
     * Format one timestamp for display.
     * @param value - epoch milliseconds, or 0.
     * @returns the localized time, or an em dash.
     */
    function timeOf(value) {
      if (!value) return '—'
      return new Date(value).toLocaleString()
    }

    /**
     * The dial connector section: the pairing requests, the paired devices and the
     * discovered dials, with the owner actions that drive them.
     * @param props - the composed slot props.
     * @returns the element tree.
     */
    function DialConnectorSection(props) {
      const { t, operations } = props
      const [summary, setSummary] = useState(undefined)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [code, setCode] = useState('')
      const mounted = useRef(true)

      /**
       * Read the console state and publish it.
       */
      const refresh = useCallback(async () => {
        try {
          const next = await operations.summary()
          if (mounted.current) setSummary(next)
        } catch (failure) {
          if (mounted.current) setError(t('readFailed') + failure.message)
        }
      }, [operations, t])

      // Poll while the section is open: the Host owns the state, and a dial
      // may ask for pairing at any moment. React tears the timer down when
      // the section unmounts.
      useEffect(() => {
        mounted.current = true
        const timer = setInterval(() => { void refresh() }, REFRESH_MS)
        void refresh()
        return () => {
          mounted.current = false
          clearInterval(timer)
        }
      }, [refresh])

      /**
       * Run one owner action and refresh the state afterwards.
       * @param action - the operation to run.
       * @param failureKey - the copy key of the failure message.
       */
      const act = useCallback(async (action, failureKey) => {
        setBusy(true)
        setError('')
        try {
          await action()
          await refresh()
        } catch (failure) {
          setError(t(failureKey) + failure.message)
        } finally {
          setBusy(false)
        }
      }, [refresh, t])

      /**
       * Approve or deny one pairing request.
       * @param ticket - the pairing request.
       * @param decision - `approve` or `deny`.
       */
      const decide = useCallback((ticket, decision) => {
        void act(() => (decision === 'approve'
          ? operations.approve(ticket.id)
          : operations.deny(ticket.id)), 'actionFailed')
      }, [act, operations])

      /**
       * Approve the request that shows the typed code.
       */
      const approveByCode = useCallback(() => {
        const digits = code.replace(/\D/g, '')
        if (digits.length !== 6) {
          setError(t('codeHint'))
          return
        }
        setCode('')
        void act(() => operations.approveByCode(digits), 'approveFailed')
      }, [act, code, operations, t])

      /**
       * Revoke one paired device.
       * @param device - the paired device.
       */
      const revoke = useCallback((device) => {
        if (!globalThis.confirm(t('revokeConfirm', { id: device.deviceId }))) return
        void act(() => operations.revoke(device.deviceId), 'actionFailed')
      }, [act, operations, t])

      /**
       * Invite one discovered dial into pairing mode.
       * @param device - the discovered dial.
       */
      const invite = useCallback((device) => {
        void act(() => operations.invite(device.ip, device.port), 'inviteFailed')
      }, [act, operations, t])

      const styles = useMemo(() => ({
        container: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '4px 2px' },
        heading: { fontSize: '15px', fontWeight: 600, margin: 0 },
        description: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', margin: 0 },
        meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
        group: { display: 'flex', flexDirection: 'column', gap: '8px' },
        groupTitle: { fontSize: '13px', fontWeight: 600, margin: 0 },
        card: {
          border: '1px solid var(--dsw-alias-border-l1)',
          borderRadius: '10px',
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        },
        grow: { flex: 1, minWidth: 0 },
        name: { fontWeight: 600, fontSize: '13px' },
        // 「已配对」角标：与设备名同行的轻量标记。
        badge: {
          marginLeft: '8px',
          padding: '1px 6px',
          borderRadius: '4px',
          border: '1px solid var(--dsw-alias-border-l2)',
          color: 'var(--dsw-alias-label-secondary)',
          fontSize: '11px',
          fontWeight: 400,
        },
        secondary: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
        code: { fontFamily: 'ui-monospace, monospace', fontSize: '20px', letterSpacing: '4px', fontWeight: 600 },
        empty: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' },
        error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '13px', minHeight: '1.2em' },
        row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        input: {
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '8px',
          padding: '4px 8px',
          fontSize: '14px',
          width: '9em',
          letterSpacing: '2px',
          background: 'transparent',
          color: 'inherit',
        },
        button: {
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'transparent',
          color: 'inherit',
          borderRadius: '8px',
          padding: '4px 12px',
          fontSize: '13px',
          cursor: 'pointer',
        },
      }), [])

      const pending = summary?.pending ?? []
      const devices = summary?.devices ?? []
      const discovered = summary?.discovered ?? []

      return h('div', { style: styles.container },
        h('h2', { style: styles.heading }, t('title')),
        h('p', { style: styles.description }, t('description')),
        summary === undefined
          ? null
          : h('div', { style: styles.meta }, t('meta', {
            proto: summary.proto,
            version: summary.pluginVersion,
            discovery: summary.discoveryPort === 0 ? t('discoveryOff') : summary.discoveryPort,
            origin: summary.webOrigin ?? '',
          })),
        h('div', { style: styles.error }, error),

        h('div', { style: styles.group },
          h('h3', { style: styles.groupTitle }, t('pendingTitle')),
          pending.length === 0
            ? h('div', { style: styles.empty }, t('pendingEmpty'))
            : pending.map((ticket) => h('div', { key: ticket.id, style: styles.card },
              h('span', { style: styles.code }, ticket.code),
              h('div', { style: styles.grow },
                h('div', { style: styles.name }, ticket.name || ticket.deviceId),
                h('div', { style: styles.secondary },
                  `${ticket.deviceId} · ${ticket.ip || t('unknownAddress')} · ${t('remaining')} ${ticket.expiresAt <= Date.now() ? t('expired') : `${Math.ceil((ticket.expiresAt - Date.now()) / 1000)}s`}`)),
              h('button', {
                type: 'button',
                style: styles.button,
                disabled: busy,
                onClick: () => decide(ticket, 'approve'),
              }, t('approve')),
              h('button', {
                type: 'button',
                style: styles.button,
                disabled: busy,
                onClick: () => decide(ticket, 'deny'),
              }, t('deny')))),
          h('div', { style: styles.row },
            h('input', {
              value: code,
              maxLength: 6,
              inputMode: 'numeric',
              placeholder: t('codePlaceholder'),
              disabled: busy,
              onChange: (event) => { setCode(event.target.value) },
            }),
            h('button', {
              type: 'button',
              style: styles.button,
              disabled: busy,
              onClick: approveByCode,
            }, t('approveByCode')))),

        h('div', { style: styles.group },
          h('h3', { style: styles.groupTitle }, t('devicesTitle')),
          devices.length === 0
            ? h('div', { style: styles.empty }, t('devicesEmpty'))
            : devices.map((device) => h('div', { key: device.deviceId, style: styles.card },
              h('div', { style: styles.grow },
                h('div', { style: styles.name }, device.name || device.deviceId),
                h('div', { style: styles.secondary },
                  `${device.deviceId} · ${t('pairedAt')} ${timeOf(device.createdAt)} · ${t('lastSeen')} ${timeOf(device.lastSeenAt)} ${device.lastSeenIp ?? ''}`)),
              h('button', {
                type: 'button',
                style: styles.button,
                disabled: busy,
                onClick: () => revoke(device),
              }, t('revoke'))))),

        h('div', { style: styles.group },
          h('h3', { style: styles.groupTitle }, t('discoveredTitle')),
          discovered.length === 0
            ? h('div', { style: styles.empty }, t('discoveredEmpty'))
            : discovered.map((device) => h('div', { key: device.ip, style: styles.card },
              h('div', { style: styles.grow },
                h('div', { style: styles.name },
                  device.name || device.id || 'Dial',
                  // 已配对的设备再次出现 = 它恢复出厂后重新申请配对
                  // （deviceId 由 MAC 派生，不随恢复出厂改变）。标注出来，
                  // 免得主人以为是另一台设备，或重复点「邀请配对」。
                  device.paired
                    ? h('span', { style: styles.badge }, t('paired'))
                    : null),
                h('div', { style: styles.secondary },
                  `${device.ip} · ${t('port')} ${device.port}${device.code ? ` · ${t('code')} ${device.code}` : ''} · ${timeOf(device.lastSeen)}`)),
              // 已配对的不再给「邀请配对」：它的令牌仍然有效，
              // 再邀请只会让人以为能再配一台设备出来。
              device.paired
                ? null
                : h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy,
                  onClick: () => invite(device),
                }, t('invite'))))))
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dial-connector: copy dictionaries')
        const t = ctx.locale.bind(NS)
        const operations = createOperations(ctx)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dial-connector',
          order: 30,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ operations }),
        }, DialConnectorSection))
      },
    }
  },
})
