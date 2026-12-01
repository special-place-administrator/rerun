import { sandboxStatusSchema, type ContextSize, type RunGoal, type SandboxStatus } from '@moldwright/contracts'
import { z } from 'zod'
import {
    ENGINE_CAPABILITY_DESKTOP,
    ENGINE_CAPABILITY_OPENCODE,
    ENGINE_CAPABILITY_CUSTOM,
    customProbeResultSchema,
    desktopStatusSchema,
    type CustomProbeInput,
    type CustomProbeResult,
    takeoverResultSchema,
    type DesktopApp,
    type DesktopStatus,
    type TakeoverResult,
    ENGINE_CAPABILITY_FILES_STREAM,
    ENGINE_CAPABILITY_FOREMAN_FILES,
    ENGINE_CAPABILITY_SCHEDULE_RENAME,
    engineDbGroupsSchema,
    engineRowUpdateResultSchema,
    engineTableViewSchema,
    engineTableViewsSchema,
    tableSourcesResultSchema,
    type EngineDbGroup,
    type TableSourcesRequest,
    type TableSourcesResult,
    type RowFilter,
    type TableView,
    type TableViewInput,
    agentArchivePlanSchema,
    agentDuplicateResultSchema,
    agentImportResultSchema,
    type AgentArchivePlan,
    type BoxPlan,
    type AgentDuplicateResult,
    type AgentImportResult,
    type ForemanBrief,
    type MessageAuthor,
    brainPageResponseSchema,
    brainPagesListSchema,
    brainProposalCountSchema,
    brainProposalResponseSchema,
    brainProposalsListSchema,
    brainRevisionContentSchema,
    brainSeedResultSchema,
    type BrainPage,
    type BrainPageSummary,
    type BrainPageWrite,
    type BrainProposal,
    type BrainProposalAccept,
    type BrainProposalStatus,
    type BrainRevision,
    type BrainSeedPage,
    type BrainSeedResult,
} from '@moldwright/contracts'
import { isNetworkFailure } from '@/lib/net/network-error'
import {
    type EngineAgentConfigPatch,
    type EngineMcpServer,
    type EngineAgentDetail,
    type EngineConnection,
    type BoxConnection,
    type BoxConnectionsList,
    type BoxConnectionUsage,
    type BoxDefault,
    type CreateBoxConnectionInput,
    type UpdateBoxConnectionInput,
    type EngineFileContent,
    type EngineFileEntry,
    type EngineMemory,
    type EngineMessage,
    type EngineProvider,
    type EngineRun,
    type EngineRunDetail,
    type EngineRunStep,
    type EngineToolCall,
    type EngineSchedule,
    type EngineTrigger,
    type EngineTriggerMethod,
    type EngineSession,
    type SessionSource,
    type EngineSkill,
    type EngineSkillSummary,
    type EngineSkillFilePayload,
    type EngineSkillProposal,
    type EngineToolFamily,
    type EngineToolList,
    type EngineMcpServerToolList,
    engineMcpServerToolListSchema,
    type EngineHealth,
    type EngineUpdateResult,
    type EngineDbTable,
    type EngineDbRows,
    type EngineUsageBucket,
    type EngineStatsPoint,
    type EngineStatsQuery,
    engineStatsResponseSchema,
    engineUsageSchema,
    engineHealthSchema,
    engineDoctorSchema,
    type EngineDoctor,
    engineUploadResultSchema,
    engineUpdateResultSchema,
    engineDbTablesListSchema,
    engineDbRowsSchema,
    engineDeleteRowsResultSchema,
    dbQueryResultSchema,
    dbExecuteResultSchema,
    type DbQueryInput,
    type DbQueryResult,
    type DbExecuteInput,
    type DbExecuteResult,
    engineAgentDetailSchema,
    engineActivatedAutomationsSchema,
    engineAgentKeysListSchema,
    boxConnectionSchema,
    boxConnectionsListSchema,
    connectionUsageSchema,
    deleteConnectionResultSchema,
    engineToolsListSchema,
    engineMcpServerStatusListSchema,
    engineMcpSessionStateListSchema,
    engineMcpReconnectResultSchema,
    type EngineMcpServerStatus,
    type EngineMcpSessionState,
    type EngineMcpReconnectResult,
    engineFileContentSchema,
    engineFileEntriesListSchema,
    engineMemoriesListSchema,
    engineMessagesListSchema,
    engineRunDetailSchema,
    engineRunsListSchema,
    engineRunStepsListSchema,
    engineToolCallsListSchema,
    engineScheduleSchema,
    engineSchedulesListSchema,
    engineTriggerSchema,
    engineTriggersListSchema,
    engineSessionSchema,
    engineSessionsListSchema,
    engineSkillSchema,
    engineSkillEnabledSchema,
    engineSkillsListSchema,
    engineSkillSummariesListSchema,
    engineSkillProposalSchema,
    engineSkillProposalsListSchema,
} from './types'

const CHAT_TIMEOUT_MS = Number(process.env.ENGINE_CHAT_TIMEOUT_MS) || 60 * 60 * 1000

const DEFAULT_TIMEOUT_MS = 10_000

const ARCHIVE_TIMEOUT_MS = 5 * 60 * 1000

function buildHeaders(conn: EngineConnection): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    if (conn.apiKey) h['Authorization'] = `Bearer ${conn.apiKey}`
    return h
}

export class EngineRequestError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message)
        this.name = 'EngineRequestError'
    }
}

export class EngineUnreachableError extends Error {
    constructor(cause: unknown) {
        super("Couldn't reach your workspace's machine. It may be restarting, try again in a moment.", { cause })
        this.name = 'EngineUnreachableError'
    }
}

async function fetchEngine(url: string, init: RequestInit): Promise<Response> {
    try {
        return await fetch(url, init)
    } catch (err) {
        if (isNetworkFailure(err)) throw new EngineUnreachableError(err)
        throw err
    }
}

export async function request<T>(conn: EngineConnection, path: string, init: RequestInit, parse: (data: unknown) => T): Promise<T> {
    const signal = init.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    const res = await fetchEngine(`${conn.baseUrl}${path}`, { ...init, signal, headers: { ...buildHeaders(conn), ...(init.headers ?? {}) } })
    if (!res.ok) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new EngineRequestError(`rerun-engine ${init.method ?? 'GET'} ${path} failed: ${res.status} ${body}`, res.status)
    }
    if (res.status === 204) return parse(null)
    const text = await res.text()
    return parse(text ? JSON.parse(text) : null)
}

export async function listConnections(conn: EngineConnection, init: RequestInit = {}): Promise<BoxConnectionsList> {
    return request(conn, '/connections', { ...init, method: 'GET' }, d => boxConnectionsListSchema.parse(d))
}

const accountConnectionsListSchema = boxConnectionsListSchema.extend({
    connections: z.array(boxConnectionSchema.extend({ credentialRejected: z.boolean().nullable().catch(null) })),
})

export async function listAccountConnections(conn: EngineConnection): Promise<z.infer<typeof accountConnectionsListSchema>> {
    return request(conn, '/connections', { method: 'GET' }, d => accountConnectionsListSchema.parse(d))
}

export async function setBoxDefault(conn: EngineConnection, pick: BoxDefault | null): Promise<void> {
    if (!pick) {
        await request(conn, '/connections/default', { method: 'DELETE' }, () => undefined)
        return
    }
    await request(conn, '/connections/default', { method: 'PUT', body: JSON.stringify(pick) }, () => undefined)
}

export async function setBoxPlan(conn: EngineConnection, plan: BoxPlan): Promise<void> {
    await request(conn, '/plan', { method: 'PUT', body: JSON.stringify(plan) }, () => undefined)
}

export async function createConnection(conn: EngineConnection, params: CreateBoxConnectionInput): Promise<BoxConnection> {
    return request(conn, '/connections', { method: 'POST', body: JSON.stringify(params) }, d => boxConnectionSchema.parse(d))
}

const PATCH_CONNECTION_TIMEOUT_MS = 20_000

export async function patchConnection(conn: EngineConnection, id: string, patch: UpdateBoxConnectionInput): Promise<BoxConnection> {
    return request(conn, `/connections/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch), signal: AbortSignal.timeout(PATCH_CONNECTION_TIMEOUT_MS) }, d => boxConnectionSchema.parse(d))
}

const PROBE_TIMEOUT_MS = 75_000

export async function probeCustomEndpoint(conn: EngineConnection, input: CustomProbeInput): Promise<CustomProbeResult> {
    return request(conn, '/connections/probe', { method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }, d => customProbeResultSchema.parse(d))
}

export async function updateConnectionKeys(conn: EngineConnection, id: string, body: { set?: Record<string, string>; remove?: string[] }): Promise<string[]> {
    return request(conn, `/connections/${encodeURIComponent(id)}/keys`, { method: 'PATCH', body: JSON.stringify(body) }, d => engineAgentKeysListSchema.parse(d).keys)
}

export async function getConnectionUsage(conn: EngineConnection, id: string): Promise<BoxConnectionUsage> {
    return request(conn, `/connections/${encodeURIComponent(id)}/usage`, { method: 'GET' }, d => connectionUsageSchema.parse(d))
}

export async function deleteConnection(conn: EngineConnection, id: string): Promise<BoxConnectionUsage> {
    return request(conn, `/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }, d => deleteConnectionResultSchema.parse(d).released)
}

export async function createAgent(conn: EngineConnection, params: { config: EngineAgentConfigPatch & { name: string }; soul?: string; install?: string; keys?: Record<string, string> }): Promise<EngineAgentDetail> {
    return request(conn, '/agents', { method: 'POST', body: JSON.stringify(params) }, d => engineAgentDetailSchema.parse(d))
}

export async function getAgent(conn: EngineConnection, id: string): Promise<EngineAgentDetail> {
    return request(conn, `/agents/${encodeURIComponent(id)}`, { method: 'GET' }, d => engineAgentDetailSchema.parse(d))
}

export async function getAgentKeys(conn: EngineConnection, id: string): Promise<{ keys: string[]; engineKeys: string[] }> {
    return request(conn, `/agents/${encodeURIComponent(id)}/keys`, { method: 'GET' }, d => {
        const parsed = engineAgentKeysListSchema.parse(d)
        return { keys: parsed.keys, engineKeys: parsed.engineKeys ?? [] }
    })
}

export async function updateAgentKeys(conn: EngineConnection, id: string, body: { set?: Record<string, string>; remove?: string[] }): Promise<string[]> {
    return request(conn, `/agents/${encodeURIComponent(id)}/keys`, { method: 'PATCH', body: JSON.stringify(body) }, d => engineAgentKeysListSchema.parse(d).keys)
}

export async function patchAgent(conn: EngineConnection, id: string, patch: EngineAgentConfigPatch & { soul?: string; install?: string }): Promise<EngineAgentDetail> {
    return request(conn, `/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }, d => engineAgentDetailSchema.parse(d))
}

export async function activateAgentAutomations(conn: EngineConnection, id: string): Promise<{ schedules: string[]; triggers: string[] }> {
    return request(conn, `/agents/${encodeURIComponent(id)}/automations/activate`, { method: 'POST' }, d => engineActivatedAutomationsSchema.parse(d))
}

export async function patchMcpServers(conn: EngineConnection, id: string, body: { upsert?: EngineMcpServer[]; remove?: string[] }): Promise<EngineAgentDetail> {
    return request(conn, `/agents/${encodeURIComponent(id)}/mcp-servers`, { method: 'PATCH', body: JSON.stringify(body) }, d => engineAgentDetailSchema.parse(d))
}

export type McpTokenBundle = {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    scope?: string
    tokenEndpoint?: string
    clientId?: string
    clientSecret?: string
    obtainedAt?: number
}

export async function putMcpToken(conn: EngineConnection, agentId: string, serverName: string, token: McpTokenBundle): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/mcp/${encodeURIComponent(serverName)}/token`, { method: 'PUT', body: JSON.stringify(token) }, () => null)
}

export async function deleteMcpToken(conn: EngineConnection, agentId: string, serverName: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/mcp/${encodeURIComponent(serverName)}/token`, { method: 'DELETE' }, () => null)
}

export async function getMcpServerStatuses(conn: EngineConnection, agentId: string, names: string[]): Promise<EngineMcpServerStatus[] | null> {
    const query = new URLSearchParams(names.map(name => ['name', name])).toString()
    try {
        return await request(conn, `/agents/${encodeURIComponent(agentId)}/mcp-servers/status?${query}`, { method: 'GET', signal: AbortSignal.timeout(20_000) }, d => engineMcpServerStatusListSchema.parse(d).servers)
    } catch (e) {
        if (e instanceof EngineRequestError && e.status === 404) return null
        throw e
    }
}

export async function getMcpSessionStates(conn: EngineConnection, agentId: string): Promise<EngineMcpSessionState[] | null> {
    try {
        return await request(conn, `/agents/${encodeURIComponent(agentId)}/mcp-servers/session`, { method: 'GET', signal: AbortSignal.timeout(20_000) }, d => engineMcpSessionStateListSchema.parse(d).servers)
    } catch (e) {
        if (e instanceof EngineRequestError && e.status === 404) return null
        throw e
    }
}

export async function reconnectMcpServer(conn: EngineConnection, agentId: string, name: string): Promise<EngineMcpReconnectResult> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(name)}/reconnect`, { method: 'POST' }, d => engineMcpReconnectResultSchema.parse(d))
}

export async function enableMcpServer(conn: EngineConnection, agentId: string, name: string, acceptUnpinned: boolean): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(name)}/enable`, { method: 'POST', body: JSON.stringify({ acceptUnpinned }) }, () => undefined)
}

export async function listMcpServerTools(conn: EngineConnection, agentId: string, name: string): Promise<EngineMcpServerToolList> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(name)}/tools`, { method: 'GET' }, d => engineMcpServerToolListSchema.parse(d))
}

export async function listAgentTools(conn: EngineConnection, agentId: string): Promise<EngineToolFamily[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/tools`, { method: 'GET' }, d => engineToolsListSchema.parse(d).families)
}

export async function getAgentToolList(conn: EngineConnection, agentId: string): Promise<EngineToolList> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/tools`, { method: 'GET' }, d => engineToolsListSchema.parse(d))
}

export const agentDataBase = (agentId: string) => `/agents/${encodeURIComponent(agentId)}/data`

export const agentFilesBase = (agentId: string) => `/agents/${encodeURIComponent(agentId)}/files`
export const SPACE_DATA_BASE = '/shared/data'

export async function listDbTables(conn: EngineConnection, base: string): Promise<EngineDbTable[]> {
    return request(conn, `${base}/tables`, { method: 'GET' }, d => engineDbTablesListSchema.parse(d).tables)
}

export async function queryDb(conn: EngineConnection, base: string, params: DbQueryInput): Promise<DbQueryResult> {
    return request(conn, `${base}/query`, { method: 'POST', body: JSON.stringify(params) }, d => dbQueryResultSchema.parse(d))
}

export async function executeDb(conn: EngineConnection, base: string, params: DbExecuteInput): Promise<DbExecuteResult> {
    return request(conn, `${base}/execute`, { method: 'POST', body: JSON.stringify(params) }, d => dbExecuteResultSchema.parse(d))
}

export type ReadDbTableRowsParams = { limit: number; offset: number; sort?: string; dir?: 'asc' | 'desc'; q?: string; columns?: string[]; where?: RowFilter[] }

export async function readDbTableRows(conn: EngineConnection, base: string, table: string, params: ReadDbTableRowsParams): Promise<EngineDbRows> {
    const qs = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset) })
    if (params.sort) qs.set('sort', params.sort)
    if (params.dir) qs.set('dir', params.dir)
    if (params.q) qs.set('q', params.q)
    if (params.columns && params.columns.length > 0) qs.set('columns', params.columns.join(','))
    if (params.where && params.where.length > 0) qs.set('where', JSON.stringify(params.where))
    return request(conn, `${base}/tables/${encodeURIComponent(table)}/rows?${qs.toString()}`, { method: 'GET' }, d => engineDbRowsSchema.parse(d))
}

export type ReadDbTableGroupsParams = { groupBy: string; sum?: string; q?: string; where?: RowFilter[] }

export async function readDbTableGroups(conn: EngineConnection, base: string, table: string, params: ReadDbTableGroupsParams): Promise<EngineDbGroup[]> {
    const qs = new URLSearchParams({ groupBy: params.groupBy })
    if (params.sum) qs.set('sum', params.sum)
    if (params.q) qs.set('q', params.q)
    if (params.where && params.where.length > 0) qs.set('where', JSON.stringify(params.where))
    return request(conn, `${base}/tables/${encodeURIComponent(table)}/groups?${qs.toString()}`, { method: 'GET' }, d => engineDbGroupsSchema.parse(d).groups)
}

export async function updateDbTableRow(conn: EngineConnection, base: string, table: string, rowid: number | string, values: Record<string, string | number | boolean | null>): Promise<Record<string, unknown>> {
    const path = `${base}/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(String(rowid))}`
    return request(conn, path, { method: 'PATCH', body: JSON.stringify({ values }) }, d => engineRowUpdateResultSchema.parse(d).row)
}

export async function readTableSources(conn: EngineConnection, base: string, rows: TableSourcesRequest['rows']): Promise<TableSourcesResult> {
    return request(conn, `${base}/sources`, { method: 'POST', body: JSON.stringify({ rows }) }, d => tableSourcesResultSchema.parse(d))
}

export async function listTableViews(conn: EngineConnection, base: string, table: string): Promise<TableView[]> {
    return request(conn, `${base}/tables/${encodeURIComponent(table)}/views`, { method: 'GET' }, d => engineTableViewsSchema.parse(d).views)
}

export async function saveTableView(conn: EngineConnection, base: string, table: string, input: TableViewInput, id?: string): Promise<TableView> {
    const path = `${base}/tables/${encodeURIComponent(table)}/views${id ? `/${encodeURIComponent(id)}` : ''}`
    return request(conn, path, { method: id ? 'PUT' : 'POST', body: JSON.stringify(input) }, d => engineTableViewSchema.parse(d).view)
}

export async function deleteTableView(conn: EngineConnection, base: string, table: string, id: string): Promise<void> {
    await request(conn, `${base}/tables/${encodeURIComponent(table)}/views/${encodeURIComponent(id)}`, { method: 'DELETE' }, () => null)
}

export type ExportDbTableParams = { format: 'csv' | 'json'; sort?: string; dir?: 'asc' | 'desc'; q?: string; where?: RowFilter[] }

export async function exportDbTable(conn: EngineConnection, base: string, table: string, params: ExportDbTableParams): Promise<Response> {
    const qs = new URLSearchParams({ format: params.format })
    if (params.sort) qs.set('sort', params.sort)
    if (params.dir) qs.set('dir', params.dir)
    if (params.q) qs.set('q', params.q)
    if (params.where && params.where.length > 0) qs.set('where', JSON.stringify(params.where))
    const headers: Record<string, string> = {}
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`
    return fetchEngine(`${conn.baseUrl}${base}/tables/${encodeURIComponent(table)}/export?${qs.toString()}`, { method: 'GET', headers })
}

export async function deleteDbTableRows(conn: EngineConnection, base: string, table: string, rowids: (number | string)[]): Promise<{ deleted: number }> {
    return request(conn, `${base}/tables/${encodeURIComponent(table)}/rows`, { method: 'DELETE', body: JSON.stringify({ rowids }) }, d => engineDeleteRowsResultSchema.parse(d))
}

export async function dropDbTable(conn: EngineConnection, base: string, table: string): Promise<void> {
    await request(conn, `${base}/tables/${encodeURIComponent(table)}`, { method: 'DELETE' }, () => null)
}

export async function purgeDbTable(conn: EngineConnection, base: string, table: string): Promise<{ deleted: number }> {
    return request(conn, `${base}/tables/${encodeURIComponent(table)}/purge`, { method: 'POST' }, d => engineDeleteRowsResultSchema.parse(d))
}

function excludeQuery(exclude: string[]): string {
    const qs = new URLSearchParams()
    for (const path of exclude) qs.append('exclude', path)
    const query = qs.toString()
    return query ? `?${query}` : ''
}

export async function planAgentArchive(conn: EngineConnection, agentId: string, exclude: string[] = []): Promise<AgentArchivePlan> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/archive/plan${excludeQuery(exclude)}`, { method: 'GET', signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS) }, d => agentArchivePlanSchema.parse(d))
}

export async function fetchAgentArchive(conn: EngineConnection, agentId: string, exclude: string[] = []): Promise<Response> {
    const headers: Record<string, string> = {}
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`
    return fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/archive${excludeQuery(exclude)}`, { method: 'GET', headers, signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS) })
}

export async function importAgentArchive(conn: EngineConnection, archive: Blob, name: string, displayName: string): Promise<AgentImportResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/gzip' }
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`
    const query = new URLSearchParams({ name, displayName })
    const res = await fetchEngine(`${conn.baseUrl}/agents/import?${query}`, { method: 'POST', headers, body: archive, signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`rerun-engine POST /agents/import failed: ${res.status} ${await res.text().catch(() => 'Unknown error')}`)
    return agentImportResultSchema.parse(await res.json())
}

export async function duplicateAgent(conn: EngineConnection, id: string, params: { name: string; displayName?: string }): Promise<AgentDuplicateResult> {
    return request(conn, `/agents/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: JSON.stringify(params), signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS) }, d => agentDuplicateResultSchema.parse(d))
}

export async function deleteAgent(conn: EngineConnection, id: string): Promise<void> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(id)}`, { method: 'DELETE', headers: buildHeaders(conn) })
    if (!res.ok && res.status !== 404) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new Error(`rerun-engine DELETE /agents/${id} failed: ${res.status} ${body}`)
    }
}

export async function listSessions(conn: EngineConnection, agentId: string): Promise<EngineSession[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/sessions`, { method: 'GET' }, d => engineSessionsListSchema.parse(d).sessions)
}

export async function getSession(conn: EngineConnection, agentId: string, sessionId: string): Promise<EngineSession | null> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`, { headers: buildHeaders(conn), signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`rerun-engine GET /agents/${agentId}/sessions/${sessionId} failed: ${res.status}`)
    return engineSessionSchema.parse(await res.json())
}

export async function getSessionMessages(conn: EngineConnection, agentId: string, sessionId: string): Promise<EngineMessage[]> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`, { headers: buildHeaders(conn) })
    if (!res.ok) return []
    return engineMessagesListSchema.parse(await res.json()).messages
}

export async function chat(conn: EngineConnection, agentId: string, params: { sessionId?: string; message: string; connectionId?: string; model?: string; source?: SessionSource; foreman?: ForemanBrief; author?: MessageAuthor; install?: boolean; userLanguage?: string; callableAgentIds?: string[]; goal?: RunGoal; contextSize?: ContextSize; copyIndex?: number }): Promise<Response> {
    return fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/chat`, {
        method: 'POST',
        headers: buildHeaders(conn),
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    })
}

export async function reconnectRun(conn: EngineConnection, agentId: string, runId: string): Promise<Response> {
    return fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`, {
        method: 'GET',
        headers: buildHeaders(conn),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    })
}

export async function listMemories(conn: EngineConnection, agentId: string): Promise<EngineMemory[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/memories`, { method: 'GET' }, d => engineMemoriesListSchema.parse(d).memories)
}

export async function createMemory(conn: EngineConnection, agentId: string, params: { content: string; kind?: string; tags?: string[] }): Promise<{ id?: string }> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/memories`, { method: 'POST', body: JSON.stringify(params) }, d => d as { id?: string })
}

export async function recallMemories(conn: EngineConnection, agentId: string, params: { query: string; limit?: number }): Promise<EngineMemory[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/memories/recall`, { method: 'POST', body: JSON.stringify(params) }, d => engineMemoriesListSchema.parse(d).memories)
}

export async function clearMemories(conn: EngineConnection, agentId: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/memories`, { method: 'DELETE' }, () => null)
}

export async function deleteMemory(conn: EngineConnection, agentId: string, memoryId: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' }, () => null)
}

export async function listFiles(conn: EngineConnection, base: string, path: string): Promise<EngineFileEntry[]> {
    return request(conn, `${base}?path=${encodeURIComponent(path)}`, { method: 'GET' }, d => engineFileEntriesListSchema.parse(d).entries)
}

export async function readFileText(conn: EngineConnection, base: string, path: string, offset = 0): Promise<EngineFileContent> {
    const page = offset > 0 ? `&offset=${offset}` : ''
    return request(conn, `${base}/read?path=${encodeURIComponent(path)}${page}`, { method: 'GET' }, d => engineFileContentSchema.parse(d))
}

export async function writeFileText(conn: EngineConnection, base: string, path: string, content: string): Promise<void> {
    await request(conn, base, { method: 'PUT', body: JSON.stringify({ path, content }) }, () => null)
}

export async function moveFile(conn: EngineConnection, base: string, from: string, to: string): Promise<void> {
    await request(conn, `${base}/move`, { method: 'POST', body: JSON.stringify({ from, to }) }, () => null)
}

export async function makeDir(conn: EngineConnection, base: string, path: string): Promise<void> {
    await request(conn, `${base}/dir`, { method: 'POST', body: JSON.stringify({ path }) }, () => null)
}

export async function deleteFile(conn: EngineConnection, base: string, path: string): Promise<void> {
    const res = await fetchEngine(`${conn.baseUrl}${base}?path=${encodeURIComponent(path)}`, { method: 'DELETE', headers: buildHeaders(conn) })
    if (!res.ok && res.status !== 404) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new Error(`rerun-engine DELETE ${base} failed: ${res.status} ${body}`)
    }
}

export async function uploadFile(conn: EngineConnection, base: string, file: File, dir: string): Promise<void> {
    const form = new FormData()
    const name = file.name.split(/[\\/]/).pop() || file.name
    form.set('file', file, name)
    const headers: Record<string, string> = {}
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`
    const qs = dir ? `?dir=${encodeURIComponent(dir)}` : ''
    const res = await fetchEngine(`${conn.baseUrl}${base}/raw${qs}`, { method: 'POST', headers, body: form })
    if (!res.ok) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new Error(`rerun-engine POST ${base}/raw failed: ${res.status} ${body}`)
    }
}

export type StreamUploadInput = {
    dir: string
    name: string
    body: ReadableStream<Uint8Array>
    size: number | null
    signal?: AbortSignal
}

export async function uploadFileStream(conn: EngineConnection, base: string, input: StreamUploadInput): Promise<{ path: string; bytes: number }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`

    const query = new URLSearchParams({ name: input.name })
    if (input.dir) query.set('dir', input.dir)
    if (input.size != null) query.set('size', String(input.size))

    const res = await fetchEngine(`${conn.baseUrl}${base}/raw?${query}`, {
        method: 'PUT',
        headers,
        body: input.body,
        signal: input.signal,
        duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    if (!res.ok) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new EngineUploadError(res.status, body)
    }
    return engineUploadResultSchema.parse(await res.json())
}

export class EngineUploadError extends Error {
    status: number
    constructor(status: number, body: string) {
        super(parseEngineError(body) ?? `rerun-engine upload failed: ${status}`)
        this.status = status
        this.name = 'EngineUploadError'
    }
}

function parseEngineError(body: string): string | null {
    try {
        const parsed: unknown = JSON.parse(body)
        const message = (parsed as { error?: unknown }).error
        return typeof message === 'string' ? message : null
    } catch {
        return null
    }
}

const CAPABILITIES_TTL_MS = 5 * 60 * 1000
const capabilityCache = new Map<string, { caps: Set<string>; at: number }>()

async function engineCapabilities(conn: EngineConnection): Promise<Set<string>> {
    const cached = capabilityCache.get(conn.baseUrl)
    if (cached && Date.now() - cached.at < CAPABILITIES_TTL_MS) return cached.caps

    const caps = new Set(await getEngineHealth(conn).then(h => h.capabilities).catch(() => []))
    capabilityCache.set(conn.baseUrl, { caps, at: Date.now() })
    return caps
}

export async function supportsStreamedUploads(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_FILES_STREAM)
}

export async function supportsForemanFiles(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_FOREMAN_FILES)
}

export async function supportsDesktop(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_DESKTOP)
}

export async function supportsOpencode(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_OPENCODE)
}

export async function supportsCustomProvider(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_CUSTOM)
}

export async function supportsScheduleRename(conn: EngineConnection): Promise<boolean> {
    return (await engineCapabilities(conn)).has(ENGINE_CAPABILITY_SCHEDULE_RENAME)
}

const DESKTOP_TIMEOUT_MS = 45_000

export async function startDesktop(conn: EngineConnection, agentId: string, timeZone?: string): Promise<DesktopStatus> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/desktop/session`, { method: 'POST', body: JSON.stringify(timeZone ? { timeZone } : {}), signal: AbortSignal.timeout(DESKTOP_TIMEOUT_MS) }, d => desktopStatusSchema.parse(d))
}

export async function openDesktopApp(conn: EngineConnection, agentId: string, app: DesktopApp): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/desktop/apps`, { method: 'POST', body: JSON.stringify({ app }), signal: AbortSignal.timeout(DESKTOP_TIMEOUT_MS) }, () => undefined)
}

export async function startTakeover(conn: EngineConnection, agentId: string, url?: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/desktop/takeover`, { method: 'POST', body: JSON.stringify(url ? { url } : {}), signal: AbortSignal.timeout(DESKTOP_TIMEOUT_MS) }, () => undefined)
}

export async function finishTakeover(conn: EngineConnection, agentId: string, { keepOpen = false } = {}): Promise<TakeoverResult> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/desktop/takeover${keepOpen ? '?keepOpen=1' : ''}`, { method: 'DELETE', signal: AbortSignal.timeout(DESKTOP_TIMEOUT_MS) }, d => takeoverResultSchema.parse(d))
}

export function forgetEngineCapabilities(conn: EngineConnection): void {
    capabilityCache.delete(conn.baseUrl)
}

export async function fetchRawFile(conn: EngineConnection, base: string, path: string, range?: string | null): Promise<Response> {
    const headers: Record<string, string> = {}
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`
    if (range) headers['Range'] = range
    return fetchEngine(`${conn.baseUrl}${base}/raw?path=${encodeURIComponent(path)}`, { method: 'GET', headers })
}

export async function listSkills(conn: EngineConnection, agentId: string): Promise<EngineSkill[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills`, { method: 'GET' }, d => engineSkillsListSchema.parse(d).skills)
}

export async function listSkillSummaries(conn: EngineConnection, agentId: string): Promise<EngineSkillSummary[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills?summary=1`, { method: 'GET' }, d => engineSkillSummariesListSchema.parse(d).skills)
}

export async function getSkill(conn: EngineConnection, agentId: string, slug: string): Promise<EngineSkill> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}`, { method: 'GET' }, d => engineSkillSchema.parse(d))
}

export async function createSkill(conn: EngineConnection, agentId: string, params: { name: string; description: string; body: string }): Promise<EngineSkill> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills`, { method: 'POST', body: JSON.stringify(params) }, d => engineSkillSchema.parse(d))
}

export type ImportSkillOptions = { name?: string; description?: string; slug?: string; overwrite?: boolean }

export async function importSkill(conn: EngineConnection, agentId: string, content: string, files: EngineSkillFilePayload[] = [], options: ImportSkillOptions = {}): Promise<EngineSkill> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/skills/import`, { method: 'POST', headers: buildHeaders(conn), body: JSON.stringify({ content, files, ...options }) })
    const data = res.status === 204 ? null : await res.json().catch(() => null)
    if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? 'Failed to import skill')
    return engineSkillSchema.parse(data)
}

export function skillFilesBase(agentId: string, slug: string): string {
    return `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}/files`
}

export async function fetchSkillArchive(conn: EngineConnection, agentId: string, slug: string): Promise<ArrayBuffer> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}/archive`, { method: 'GET', headers: buildHeaders(conn) })
    if (!res.ok) throw new Error(`Failed to download skill ${slug}: ${res.status}`)
    return res.arrayBuffer()
}

export async function updateSkill(conn: EngineConnection, agentId: string, slug: string, patch: { description?: string; body?: string }): Promise<EngineSkill> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify(patch) }, d => engineSkillSchema.parse(d))
}

export async function setSkillEnabled(conn: EngineConnection, agentId: string, slug: string, enabled: boolean): Promise<{ slug: string; enabled: boolean }> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) }, d => engineSkillEnabledSchema.parse(d))
}

export async function deleteSkill(conn: EngineConnection, agentId: string, slug: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(slug)}`, { method: 'DELETE' }, () => null)
}

export async function listSkillProposals(conn: EngineConnection, agentId: string, sessionId: string): Promise<EngineSkillProposal[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skill-proposals?session=${encodeURIComponent(sessionId)}`, { method: 'GET' }, d => engineSkillProposalsListSchema.parse(d).proposals)
}

export async function decideSkillProposal(conn: EngineConnection, agentId: string, proposalId: string, decision: 'accept' | 'dismiss'): Promise<EngineSkillProposal> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/skill-proposals/${encodeURIComponent(proposalId)}/${decision}`, { method: 'POST' }, d => engineSkillProposalSchema.parse((d as { proposal: unknown }).proposal))
}

export type ScheduleCreateParams = { name: string; description?: string; body: string; cron?: string; runAt?: string; timezone?: string; enabled?: boolean; connectionId?: string | null; provider?: EngineProvider | null; model?: string | null }
export type ScheduleUpdateParams = { name?: string; description?: string; body?: string; cron?: string; runAt?: string; timezone?: string; enabled?: boolean; connectionId?: string | null; provider?: EngineProvider | null; model?: string | null }

export async function listSchedules(conn: EngineConnection, agentId: string, init: RequestInit = {}): Promise<EngineSchedule[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/schedules`, { ...init, method: 'GET' }, d => engineSchedulesListSchema.parse(d).schedules)
}

export async function createSchedule(conn: EngineConnection, agentId: string, params: ScheduleCreateParams): Promise<EngineSchedule> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/schedules`, { method: 'POST', body: JSON.stringify(params) }, d => engineScheduleSchema.parse(d))
}

export async function getSchedule(conn: EngineConnection, agentId: string, slug: string): Promise<EngineSchedule> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/schedules/${encodeURIComponent(slug)}`, { method: 'GET' }, d => engineScheduleSchema.parse(d))
}

export async function updateSchedule(conn: EngineConnection, agentId: string, slug: string, patch: ScheduleUpdateParams): Promise<EngineSchedule> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/schedules/${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify(patch) }, d => engineScheduleSchema.parse(d))
}

export async function runScheduleNow(conn: EngineConnection, agentId: string, slug: string): Promise<{ runId: string; sessionId: string }> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/schedules/${encodeURIComponent(slug)}/run`, { method: 'POST' }, d => d as { runId: string; sessionId: string })
}

export async function deleteSchedule(conn: EngineConnection, agentId: string, slug: string): Promise<void> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/schedules/${encodeURIComponent(slug)}`, { method: 'DELETE', headers: buildHeaders(conn) })
    if (!res.ok && res.status !== 404) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new Error(`rerun-engine DELETE /agents/${agentId}/schedules/${slug} failed: ${res.status} ${body}`)
    }
}

export type TriggerCreateParams = { name: string; description?: string; body: string; methods?: EngineTriggerMethod[]; enabled?: boolean; connectionId?: string | null; provider?: EngineProvider | null; model?: string | null }
export type TriggerUpdateParams = { description?: string; body?: string; methods?: EngineTriggerMethod[]; enabled?: boolean; connectionId?: string | null; provider?: EngineProvider | null; model?: string | null }
export type TriggerFirePayload = { token: string; method: EngineTriggerMethod; query: string; contentType: string; body: string; bodyBytes: number }
export type TriggerFireOutcome = { status: number; runId?: string; sessionId?: string; allow?: EngineTriggerMethod[] }

export async function listTriggers(conn: EngineConnection, agentId: string): Promise<EngineTrigger[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/triggers`, { method: 'GET' }, d => engineTriggersListSchema.parse(d).triggers)
}

export async function createTrigger(conn: EngineConnection, agentId: string, params: TriggerCreateParams): Promise<EngineTrigger> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/triggers`, { method: 'POST', body: JSON.stringify(params) }, d => engineTriggerSchema.parse(d))
}

export async function getTrigger(conn: EngineConnection, agentId: string, slug: string): Promise<EngineTrigger> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/triggers/${encodeURIComponent(slug)}`, { method: 'GET' }, d => engineTriggerSchema.parse(d))
}

export async function updateTrigger(conn: EngineConnection, agentId: string, slug: string, patch: TriggerUpdateParams): Promise<EngineTrigger> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/triggers/${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify(patch) }, d => engineTriggerSchema.parse(d))
}

export async function rotateTriggerToken(conn: EngineConnection, agentId: string, slug: string): Promise<EngineTrigger> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/triggers/${encodeURIComponent(slug)}/rotate`, { method: 'POST' }, d => engineTriggerSchema.parse(d))
}

export async function deleteTrigger(conn: EngineConnection, agentId: string, slug: string): Promise<void> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/triggers/${encodeURIComponent(slug)}`, { method: 'DELETE', headers: buildHeaders(conn) })
    if (!res.ok && res.status !== 404) {
        const body = await res.text().catch(() => 'Unknown error')
        throw new Error(`rerun-engine DELETE /agents/${agentId}/triggers/${slug} failed: ${res.status} ${body}`)
    }
}

export async function fireTrigger(conn: EngineConnection, agentId: string, slug: string, payload: TriggerFirePayload, signal?: AbortSignal): Promise<TriggerFireOutcome> {
    const res = await fetchEngine(`${conn.baseUrl}/agents/${encodeURIComponent(agentId)}/triggers/${encodeURIComponent(slug)}/fire`, {
        method: 'POST',
        headers: buildHeaders(conn),
        body: JSON.stringify(payload),
        signal: signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    const data = (await res.json().catch(() => ({}))) as { runId?: string; sessionId?: string; allow?: EngineTriggerMethod[] }
    return { status: res.status, runId: data.runId, sessionId: data.sessionId, allow: data.allow }
}

export async function getEngineHealth(conn: EngineConnection): Promise<EngineHealth> {
    return request(conn, '/health', { method: 'GET', signal: AbortSignal.timeout(5000) }, d => engineHealthSchema.parse(d))
}

export async function getEngineDoctor(conn: EngineConnection): Promise<EngineDoctor | null> {
    const res = await fetchEngine(`${conn.baseUrl}/doctor`, { headers: buildHeaders(conn), signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`rerun-engine GET /doctor failed: ${res.status}`)
    return engineDoctorSchema.parse(await res.json())
}

export async function getSandboxStatus(conn: EngineConnection): Promise<SandboxStatus> {
    return request(conn, '/sandbox', { method: 'GET', signal: AbortSignal.timeout(5000) }, d => sandboxStatusSchema.parse(d))
}

export type EngineUpdateArtifact = { url: string; sha256: string; commit: string; bytes?: number }

export async function requestEngineUpdate(conn: EngineConnection, force = false, artifact?: EngineUpdateArtifact): Promise<EngineUpdateResult> {
    return request(conn, '/update', { method: 'POST', body: JSON.stringify({ force, ...(artifact ? { artifact } : {}) }), signal: AbortSignal.timeout(15000) }, d => engineUpdateResultSchema.parse(d))
}

export type RunFilter = { limit?: number; sessionId?: string; status?: EngineRun['status'] }

export async function listRuns(conn: EngineConnection, agentId: string, { limit, sessionId, status }: RunFilter = {}): Promise<EngineRun[]> {
    const params = new URLSearchParams()
    if (limit) params.set('limit', String(limit))
    if (sessionId) params.set('session', sessionId)
    if (status) params.set('status', status)
    const qs = params.size > 0 ? `?${params}` : ''
    return request(conn, `/agents/${encodeURIComponent(agentId)}/runs${qs}`, { method: 'GET' }, d => engineRunsListSchema.parse(d).runs)
}

export async function getRun(conn: EngineConnection, agentId: string, runId: string): Promise<EngineRunDetail> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`, { method: 'GET' }, d => engineRunDetailSchema.parse(d))
}

export async function getRunSteps(conn: EngineConnection, agentId: string, runId: string): Promise<EngineRunStep[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/steps`, { method: 'GET' }, d => engineRunStepsListSchema.parse(d).steps)
}

export async function getRunTools(conn: EngineConnection, agentId: string, runId: string): Promise<EngineToolCall[]> {
    return request(conn, `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/tools`, { method: 'GET' }, d => engineToolCallsListSchema.parse(d).tools)
}

export async function getAgentUsage(conn: EngineConnection, agentId: string, range?: string): Promise<EngineUsageBucket[]> {
    const qs = range ? `?range=${encodeURIComponent(range)}` : ''
    return request(conn, `/agents/${encodeURIComponent(agentId)}/usage${qs}`, { method: 'GET' }, d => engineUsageSchema.parse(d).buckets)
}

export async function getAgentStats(conn: EngineConnection, agentId: string, query: EngineStatsQuery): Promise<EngineStatsPoint[]> {
    const qs = new URLSearchParams({
        dataset: query.dataset,
        metric: query.metric,
        groupBy: query.groupBy,
        range: query.range,
        ...(query.status ? { status: query.status } : {}),
    })
    return request(conn, `/agents/${encodeURIComponent(agentId)}/stats?${qs}`, { method: 'GET' }, d => engineStatsResponseSchema.parse(d).points)
}

export async function cancelRun(conn: EngineConnection, agentId: string, runId: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }, () => null)
}

export async function cancelSubRun(conn: EngineConnection, agentId: string, runId: string, taskId: string): Promise<void> {
    await request(conn, `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' }, () => null)
}

export type BrainPageDetail = { page: BrainPage; revisions: BrainRevision[] }

export async function listBrainPages(conn: EngineConnection): Promise<BrainPageSummary[]> {
    return request(conn, '/brain/pages', { method: 'GET' }, d => brainPagesListSchema.parse(d).pages)
}

export async function readBrainPage(conn: EngineConnection, slug: string): Promise<BrainPageDetail> {
    return request(conn, `/brain/pages/${encodeURIComponent(slug)}`, { method: 'GET' }, d => brainPageResponseSchema.parse(d))
}

export async function writeBrainPage(conn: EngineConnection, slug: string, body: BrainPageWrite): Promise<BrainPageDetail> {
    return request(conn, `/brain/pages/${encodeURIComponent(slug)}`, { method: 'PUT', body: JSON.stringify(body) }, d => brainPageResponseSchema.parse(d))
}

export async function deleteBrainPage(conn: EngineConnection, slug: string): Promise<void> {
    await request(conn, `/brain/pages/${encodeURIComponent(slug)}`, { method: 'DELETE' }, () => undefined)
}

export async function readBrainRevision(conn: EngineConnection, slug: string, revisionId: string): Promise<{ revision: BrainRevision; content: string }> {
    return request(conn, `/brain/pages/${encodeURIComponent(slug)}/revisions/${encodeURIComponent(revisionId)}`, { method: 'GET' }, d => brainRevisionContentSchema.parse(d))
}

export async function revertBrainPage(conn: EngineConnection, slug: string, revisionId: string, author: string, expectedHash?: string): Promise<BrainPageDetail> {
    return request(conn, `/brain/pages/${encodeURIComponent(slug)}/revert/${encodeURIComponent(revisionId)}`, { method: 'POST', body: JSON.stringify({ author, expectedHash }) }, d => brainPageResponseSchema.parse(d))
}

export async function confirmBrainSections(conn: EngineConnection, slug: string, headings: string[] | null): Promise<BrainPageDetail> {
    return request(conn, `/brain/pages/${encodeURIComponent(slug)}/confirm`, { method: 'POST', body: JSON.stringify({ headings }) }, d => brainPageResponseSchema.parse(d))
}

export async function listBrainProposals(conn: EngineConnection, status?: BrainProposalStatus): Promise<BrainProposal[]> {
    const qs = status ? `?status=${status}` : ''
    return request(conn, `/brain/proposals${qs}`, { method: 'GET' }, d => brainProposalsListSchema.parse(d).proposals)
}

export async function countBrainProposals(conn: EngineConnection): Promise<number> {
    return request(conn, '/brain/proposals/count', { method: 'GET' }, d => brainProposalCountSchema.parse(d).count)
}

export async function decideBrainProposal(conn: EngineConnection, proposalId: string, decision: 'accept' | 'dismiss', body: BrainProposalAccept): Promise<BrainProposal> {
    return request(conn, `/brain/proposals/${encodeURIComponent(proposalId)}/${decision}`, { method: 'POST', body: JSON.stringify(body) }, d => brainProposalResponseSchema.parse(d).proposal)
}

export async function seedBrain(conn: EngineConnection, pages: BrainSeedPage[]): Promise<BrainSeedResult> {
    return request(conn, '/brain/seed', { method: 'POST', body: JSON.stringify({ pages }), signal: AbortSignal.timeout(60_000) }, d => brainSeedResultSchema.parse(d))
}
