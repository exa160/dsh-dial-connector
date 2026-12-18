/**
 * Plugin configuration schema and its load-time validation.
 *
 * Every deployment-varying choice is a Config field; protocol constants and
 * security invariants stay fixed in code. Misconfiguration fails loud at load.
 */

import z from '@deepseek-ai/schemastery'
import { clampInt } from './util.js'

/** Required configuration schema of the dial-connector plugin. */
export const Config = z.object({
  /** UDP port the discovery socket binds; 0 disables discovery. */
  discoveryPort: z.number().default(48183),
  /** Maximum paired devices retained in the credential store. */
  maxDevices: z.number().default(8),
  /** One pairing ticket's lifetime in milliseconds. */
  pairingTicketTtlMs: z.number().default(120000),
  /** Maximum simultaneously retained pairing tickets. */
  maxPendingPairs: z.number().default(8),
  /** Maximum pairing creations per client IP per minute. */
  pairCreatePerMinute: z.number().default(12),
  /** Root sessions shown on the dial, one encoder detent each. */
  sessionsShown: z.number().default(16),
  /** Characters of the last assistant reply returned by the detail endpoint. */
  detailTailChars: z.number().default(1200),
  /** Minimum interval between two SSE `tail` frames of one agent, in milliseconds. */
  liveTailIntervalMs: z.number().default(300),
  /** Minimum interval between two SSE `sessions` list frames, in milliseconds. */
  listFrameIntervalMs: z.number().default(1000),
  /**
   * How long the cold-session snapshot stays fresh, in milliseconds.
   *
   * The Host's only listing face for the cold corpus walks the persistence
   * root (one `stat` per stored session). The dial reads that listing at
   * most once per this window instead of once per event, so the root is
   * walked at most once per window no matter how busy the agent is.
   */
  corpusTtlMs: z.number().default(30000),
})

/**
 * Validate the facts the schema cannot express, before anything registers.
 * @param config - validated config value handed to `apply`.
 * @throws when a value is outside its load-time contract.
 */
export function assertConfig(config) {
  if (!Number.isInteger(config.discoveryPort) || config.discoveryPort < 0 || config.discoveryPort > 65535) {
    throw new Error('dial-connector: discoveryPort must be an integer between 0 and 65535 (0 disables discovery)')
  }
  const intFields = [
    ['maxDevices', 1, 64],
    ['pairingTicketTtlMs', 15000, 3600000],
    ['maxPendingPairs', 1, 64],
    ['pairCreatePerMinute', 1, 600],
    ['sessionsShown', 1, 64],
    ['detailTailChars', 100, 20000],
    ['liveTailIntervalMs', 100, 10000],
    ['listFrameIntervalMs', 250, 60000],
    ['corpusTtlMs', 1000, 600000],
  ]
  for (const [field, min, max] of intFields) {
    if (!Number.isInteger(config[field]) || config[field] < min || config[field] > max) {
      throw new Error(`dial-connector: ${field} must be an integer between ${min} and ${max}`)
    }
  }
}

/**
 * Normalize a validated config into the exact numeric contract the runtime uses.
 * @param config - validated config value.
 * @returns a plain object with clamped integer fields.
 */
export function resolveConfig(config) {
  const resolved = { ...config }
  for (const key of ['discoveryPort', 'maxDevices', 'pairingTicketTtlMs', 'maxPendingPairs', 'pairCreatePerMinute', 'sessionsShown', 'detailTailChars', 'liveTailIntervalMs', 'listFrameIntervalMs', 'corpusTtlMs']) {
    resolved[key] = clampInt(config[key], 0, 2 ** 31 - 1)
  }
  return resolved
}
