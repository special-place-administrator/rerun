import { workspaceActor } from '@/app/api/_auth/access'
import { afterEach, expect, it, vi } from 'vitest'

import { dispatchAccountTool } from './mcp-account.service'

vi.mock('@/supabase/serviceRole', () => ({ createServiceRoleClient: vi.fn() }))
vi.mock('@/lib/triggers/webhook', () => ({ MAX_TRIGGER_BODY_BYTES: 1, triggerWebhookUrl: vi.fn() }))
vi.mock('./chat.service', () => ({ ensureSessionRow: vi.fn(), resolveAgentTarget: vi.fn() }))
vi.mock('./workspace-engine.service', () => ({ NoEngineError: class NoEngineError extends Error {}, getWorkspaceConnection: async () => ({ baseUrl: 'http://engine.fixture.test', apiKey: '' }) }))
vi.mock('./agent.service', () => ({}))
vi.mock('./agent-setup.service', () => ({}))
vi.mock('./services.service', () => ({}))
vi.mock('./mcp-shares.service', () => ({}))
vi.mock('./engine-plan.service', () => ({}))

afterEach(() => vi.unstubAllGlobals())

it.each([
    { label: 'explicit healthy', wire: { credentialRejected: false }, connected: true, expected: false },
    { label: 'explicit rejected', wire: { credentialRejected: true }, connected: true, expected: true },
    { label: 'explicit healthy but disconnected', wire: { credentialRejected: false }, connected: false, expected: false },
    { label: 'absent', wire: {}, connected: true, expected: null },
    { label: 'string false', wire: { credentialRejected: 'false' }, connected: true, expected: null },
    { label: 'numeric zero', wire: { credentialRejected: 0 }, connected: true, expected: null },
    { label: 'null', wire: { credentialRejected: null }, connected: false, expected: null },
    { label: 'raw error object', wire: { credentialRejected: { message: 'synthetic-health-error' } }, connected: true, expected: null },
])('projects $label credential health from the engine without changing connected or exposing raw details', async ({ wire, connected, expected }) => {
    const summary = { id: 'fixture', name: 'Fixture', provider: 'custom', models: ['vendor/model'], connected }
    const fetchEngine = vi.fn(async () => Response.json({
        default: null,
        connections: [{
            ...summary,
            ...wire,
            createdAt: '2026-01-01T00:00:00.000Z',
            extraModels: ['vendor/extra'],
            error: 'synthetic-provider-error',
            auth: { token: 'synthetic-auth' },
            signIn: { minutesLeft: 180, renewalDue: true, token: 'synthetic-sign-in' },
        }],
    }))
    vi.stubGlobal('fetch', fetchEngine)

    await expect(dispatchAccountTool(workspaceActor(7), 'list_ai_connections', {})).resolves.toStrictEqual({
        default: null,
        connections: [{
            ...summary,
            models: ['vendor/model', 'vendor/extra'],
            credentialRejected: expected,
            isDefault: false,
            planLimits: null,
            signIn: { minutesLeft: 180, renewalDue: true },
        }],
    })
    expect(fetchEngine).toHaveBeenCalledExactlyOnceWith('http://engine.fixture.test/connections', expect.objectContaining({ method: 'GET' }))
})
