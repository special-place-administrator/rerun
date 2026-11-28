import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { writeFileAtomic } from '../lib/atomic-write.js'
import {
    PROVIDER_LABELS,
    RERUN_CONNECTION_ID,
    RERUN_MODEL,
    DEFAULT_CONNECTION_MODELS,
    connectionConfigSchema,
    type ConnectionConfig,
    type CreateConnectionInput,
    type UpdateConnectionInput,
    type UpdateConnectionKeysInput,
} from '@moldwright/contracts'
import { connectionConfigPath, connectionDir, connectionEnvPath, connectionsDir } from '../config/paths.js'
import { readEnvFile, serializeEnv, writeEnvFile } from '../lib/env-file.js'
import { badRequest, HttpError } from '../lib/errors.js'
import { newId, nowIso } from '../lib/ids.js'
import { forgetCredentialRejected } from './credential-rejections.js'
import { CODEX_GENERATION_KEY, connectionExists } from './loader.js'
import { withConnectionLock } from './lock.js'
import { forgetCliModels } from './cli-models.js'
import { clearPlanLimitLatch, forgetPlanLimits } from './plan-limits.js'
import { forgetCustomCatalog } from './custom-catalog.js'
import { forgetProviderCatalog } from './provider-catalog.js'
import { getConnection, reloadConnection, unloadConnection } from './registry.js'
import type { LoadedConnection } from './types.js'

async function writeConfig(id: string, config: ConnectionConfig): Promise<void> {
    await writeFileAtomic(connectionConfigPath(id), `${JSON.stringify(config, null, 4)}\n`, { mode: 0o600 })
}

function assertCustomHasBaseUrl(config: ConnectionConfig): void {
    if (config.provider === 'custom' && !config.baseUrl) throw badRequest('A custom connection needs a base URL')
}

function assertNoInlineCredentials(baseUrl: string | undefined): void {
    if (!baseUrl) return
    let parsed: URL
    try {
        parsed = new URL(baseUrl)
    } catch {
        throw badRequest('Invalid base URL')
    }
    if (parsed.username || parsed.password) throw new HttpError(400, "A base URL cannot carry a username or password: put user:password in the connection's base URL credentials field (CUSTOM_BASE_URL_AUTH) instead.", 'base_url_inline_credentials')
}

function assertPublicKeys(names: string[]): void {
    if (names.some(k => k.trim() === CODEX_GENERATION_KEY)) throw badRequest('Internal credential metadata is not a connection key')
}

export async function createConnection(input: CreateConnectionInput, id = newId()): Promise<LoadedConnection> {
    const config = connectionConfigSchema.parse({
        name: input.name,
        provider: input.provider,
        models: input.models,
        baseUrl: input.baseUrl,
        extraModels: input.extraModels,
        contextWindow: input.contextWindow,
        vision: input.vision,
        createdAt: nowIso(),
    })
    assertCustomHasBaseUrl(config)
    assertNoInlineCredentials(config.baseUrl)
    assertPublicKeys(Object.keys(input.keys))
    serializeEnv(input.keys)
    return withConnectionLock(id, async () => {
        await mkdir(connectionDir(id), { recursive: true, mode: 0o700 })
        await writeConfig(id, config)
        await writeEnvFile(connectionEnvPath(id), input.keys)
        return reloadConnection(id)
    })
}

export async function patchConnection(id: string, patch: UpdateConnectionInput): Promise<LoadedConnection> {
    if (id === RERUN_CONNECTION_ID && patch.name !== undefined) throw badRequest('The Rerun connection cannot be renamed')
    if (id === RERUN_CONNECTION_ID && patch.models && !patch.models.includes(RERUN_MODEL)) throw badRequest('Rerun Balanced cannot be switched off')
    return withConnectionLock(id, async () => {
        const current = await getConnection(id)
        const next = connectionConfigSchema.parse({ ...current.config, ...patch })
        assertCustomHasBaseUrl(next)
        if (next.baseUrl !== current.config.baseUrl) assertNoInlineCredentials(next.baseUrl)
        await writeConfig(id, next)
        if (next.baseUrl !== current.config.baseUrl) {
            forgetCredentialRejected(id)
            clearPlanLimitLatch(id)
            forgetCustomCatalog(id)
            forgetProviderCatalog(id)
        }
        return reloadConnection(id)
    })
}

export async function updateConnectionKeys(id: string, { set, remove }: UpdateConnectionKeysInput): Promise<string[]> {
    if (id === RERUN_CONNECTION_ID) throw badRequest('The Rerun connection is keyless')
    assertPublicKeys([...Object.keys(set), ...remove])
    return withConnectionLock(id, async () => {
        const current = await getConnection(id)
        const path = connectionEnvPath(id)
        const next = await readEnvFile(path)
        for (const key of remove) delete next[key]
        for (const [key, value] of Object.entries(set)) next[key] = value
        if (current.config.provider === 'codex') next[CODEX_GENERATION_KEY] = randomUUID()
        await writeEnvFile(path, next)
        clearPlanLimitLatch(id)
        forgetPlanLimits(id)
        forgetCliModels(id)
        forgetCustomCatalog(id)
        forgetProviderCatalog(id)
        forgetCredentialRejected(id)
        await reloadConnection(id)
        return Object.keys(next).filter(k => k !== CODEX_GENERATION_KEY).sort()
    })
}

export function assertConnectionDeletable(id: string): void {
    if (id === RERUN_CONNECTION_ID) throw badRequest('The Rerun connection cannot be deleted')
}

export async function deleteConnection(id: string): Promise<void> {
    assertConnectionDeletable(id)
    await withConnectionLock(id, async () => {
        clearPlanLimitLatch(id)
        forgetPlanLimits(id)
        forgetCliModels(id)
        forgetCustomCatalog(id)
        forgetProviderCatalog(id)
        forgetCredentialRejected(id)
        await rm(connectionDir(id), { recursive: true, force: true })
        unloadConnection(id)
    })
}

export async function ensureMoldwrightConnection(): Promise<void> {
    await mkdir(connectionsDir(), { recursive: true })
    if (connectionExists(RERUN_CONNECTION_ID)) {
        const { models } = (await getConnection(RERUN_CONNECTION_ID)).config
        const missing = DEFAULT_CONNECTION_MODELS.rerun.filter(id => !models.includes(id))
        if (missing.length === 0) return
        const head = missing.filter(id => id === RERUN_MODEL)
        const tail = missing.filter(id => id !== RERUN_MODEL)
        await patchConnection(RERUN_CONNECTION_ID, { models: [...head, ...models, ...tail] })
        return
    }
    await createConnection({ name: PROVIDER_LABELS.rerun, provider: 'rerun', models: DEFAULT_CONNECTION_MODELS.rerun, extraModels: [], keys: {} }, RERUN_CONNECTION_ID)
}
