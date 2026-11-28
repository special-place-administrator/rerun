import { agentExists, loadAgentFromDisk } from './loader.js'
import type { LoadedAgent } from './types.js'
import { HttpError, notFound } from '../lib/errors.js'
import { releaseAgentMcp } from '../tools/mcp-pool.js'
import { isEnabledMcpServer } from '../tools/mcp.js'

const cache = new Map<string, LoadedAgent>()
const pending = new Map<string, Promise<LoadedAgent>>()
// A committed config update still needs reconciliation if its load fails or is superseded.
const needsMcpReconcile = new Set<string>()

function forgetAgent(id: string): void {
    cache.delete(id)
    pending.delete(id)
}

function startAgentLoad(id: string): Promise<LoadedAgent> {
    const loading = loadAgentFromDisk(id)
    async function publish(): Promise<LoadedAgent> {
        try {
            const agent = await loading
            if (!agentExists(id)) throw notFound('agent')
            if (pending.get(id) !== publication) throw new HttpError(409, 'Agent changed while loading; retry the request.')
            if (needsMcpReconcile.has(id)) {
                const declared = agent.config.mcpServers.filter(isEnabledMcpServer).map(server => server.name)
                releaseAgentMcp(id, declared)
                needsMcpReconcile.delete(id)
            }
            cache.set(id, agent)
            return agent
        } finally {
            if (pending.get(id) === publication) {
                pending.delete(id)
                if (needsMcpReconcile.has(id) && !agentExists(id)) needsMcpReconcile.delete(id)
            }
        }
    }
    const publication = publish()
    pending.set(id, publication)
    return publication
}

function getOrLoadAgent(id: string): LoadedAgent | Promise<LoadedAgent> {
    if (!agentExists(id)) {
        forgetAgent(id)
        needsMcpReconcile.delete(id)
        throw notFound('agent')
    }
    return cache.get(id) ?? pending.get(id) ?? startAgentLoad(id)
}

export async function getAgent(id: string): Promise<LoadedAgent> {
    return getOrLoadAgent(id)
}

export function unloadAgent(id: string): void {
    forgetAgent(id)
    needsMcpReconcile.delete(id)
    releaseAgentMcp(id)
}

export function clearAgentCache(): void {
    cache.clear()
    pending.clear()
}

export async function reloadAgent(id: string): Promise<LoadedAgent> {
    forgetAgent(id)
    needsMcpReconcile.add(id)
    return getOrLoadAgent(id)
}

export function activeAgentCount(): number {
    return cache.size
}
