import { CONNECTION_TOKEN_KEY } from '@moldwright/contracts'
import { withConnectionLock } from './lock.js'
import { findConnection } from './registry.js'
import type { LoadedConnection } from './types.js'

type ConnectionMutation = (current: LoadedConnection) => void | Promise<void>

export function forInvokedCredential(connection: LoadedConnection) {
    const key = CONNECTION_TOKEN_KEY[connection.config.provider]
    const token = connection.env[key]
    return (mutate: ConnectionMutation) => withCurrentConnection(connection, current => {
        if (current.env[key] === token) return mutate(current)
    })
}

export function withCurrentConnection(connection: LoadedConnection, mutate: ConnectionMutation): Promise<void> {
    return withConnectionLock(connection.id, async () => {
        if (await findConnection(connection.id) === connection) await mutate(connection)
    })
}
