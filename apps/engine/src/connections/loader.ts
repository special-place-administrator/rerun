import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { CONNECTION_TOKEN_KEY, RERUN_CONNECTION_ID, connectionConfigSchema, type ConnectionSummary } from '@moldwright/contracts'
import { connectionConfigPath, connectionEnvPath, connectionsDir } from '../config/paths.js'
import { readEnvFile } from '../lib/env-file.js'
import { env } from '../config/env.js'
import { isCredentialRejected } from './credential-rejections.js'
import { claudeSignInLeft } from './claude-token.js'
import { readCliModels } from './cli-models.js'
import { readPlanLimits } from './plan-limits.js'
import { opencodeProviderModels } from './opencode-catalog.js'
import { customDiscoveredModels } from './custom-catalog.js'
import { providerDiscoveredModels } from './provider-catalog.js'
import type { LoadedConnection } from './types.js'

export const CODEX_GENERATION_KEY = 'RERUN_INTERNAL_CODEX_GENERATION'

export function connectionExists(id: string): boolean {
    return existsSync(connectionConfigPath(id))
}

export async function loadConnectionFromDisk(id: string): Promise<LoadedConnection> {
    const config = connectionConfigSchema.parse(JSON.parse(await readFile(connectionConfigPath(id), 'utf8')))
    const { [CODEX_GENERATION_KEY]: codexGeneration, ...env } = await readEnvFile(connectionEnvPath(id))
    return { id, config, env, codexGeneration }
}

export async function listConnectionIds(): Promise<string[]> {
    const root = connectionsDir()
    if (!existsSync(root)) return []
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter(e => e.isDirectory() && connectionExists(e.name)).map(e => e.name)
}

export function isConnected(connection: LoadedConnection): boolean {
    if (connection.id === RERUN_CONNECTION_ID) {
        const { RERUN_HUB_BASE_URL, RERUN_API_KEY } = env()
        return !!RERUN_HUB_BASE_URL && !!RERUN_API_KEY
    }
    if (connection.config.provider === 'custom') return !!connection.config.baseUrl
    const key = CONNECTION_TOKEN_KEY[connection.config.provider]
    return !!key && !!connection.env[key]
}

export function toSummary(connection: LoadedConnection): ConnectionSummary {
    const credentialRejected = isCredentialRejected(connection.id)
    return {
        id: connection.id,
        ...connection.config,
        connected: !credentialRejected && isConnected(connection),
        credentialRejected,
        planLimits: readPlanLimits(connection.id),
        signIn: connection.config.provider === 'claude' ? claudeSignInLeft(connection) : null,
        cliModels: readCliModels(connection.id),
        providerModels: connection.config.provider === 'opencode' ? opencodeProviderModels() : null,
        discoveredModels: connection.config.provider === 'custom' ? customDiscoveredModels(connection.id) : providerDiscoveredModels(connection.id),
    }
}
