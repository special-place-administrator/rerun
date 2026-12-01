import { CONNECTION_TOKEN_KEY, OPENCODE_USAGE_URL } from '@moldwright/contracts'
import { logger } from '../lib/logger.js'
import { opencodeUserAgent } from '../runtime/build-info.js'
import { planLimitWindowsFromOpencode, recordPlanLimits } from './plan-limits.js'
import { forInvokedCredential } from './current-connection.js'
import type { LoadedConnection } from './types.js'

const READ_TIMEOUT_MS = 8000
const STALE_AFTER_MS = 5 * 60_000

const inFlight = new WeakMap<LoadedConnection, Promise<void>>()
const attemptedAt = new WeakMap<LoadedConnection, number>()

export function refreshOpencodePlanLimits(connection: LoadedConnection | null): Promise<void> {
    const key = connection?.config.provider === 'opencode' ? connection.env[CONNECTION_TOKEN_KEY.opencode] : undefined
    if (!connection || !key) return Promise.resolve()

    const pending = inFlight.get(connection)
    if (pending) return pending

    attemptedAt.set(connection, Date.now())
    const update = forInvokedCredential(connection)
    const task = (async () => {
        const response = await fetch(OPENCODE_USAGE_URL, {
            headers: { Authorization: `Bearer ${key}`, 'User-Agent': opencodeUserAgent() },
            redirect: 'error',
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        })
        if (!response.ok) return
        const windows = planLimitWindowsFromOpencode(await response.json().catch(() => null))
        await update(current => recordPlanLimits(current.id, windows))
    })()
        .catch(err => logger.warn({ connection: connection.id, err: (err as Error).message }, 'opencode plan limits read failed'))
        .finally(() => inFlight.delete(connection))

    inFlight.set(connection, task)
    return task
}

export function pendingOpencodePlanLimits(connection: LoadedConnection): Promise<void> | undefined {
    return inFlight.get(connection)
}

export function refreshStaleOpencodePlanLimits(connections: LoadedConnection[]): void {
    for (const connection of connections) {
        if (connection.config.provider !== 'opencode') continue
        if (Date.now() - (attemptedAt.get(connection) ?? 0) < STALE_AFTER_MS) continue
        void refreshOpencodePlanLimits(connection)
    }
}
