'use server'

import { AuthorizationError, requireWorkspaceContext } from '@/app/api/_auth/ownership'
import { findWorkspaceEngine } from '@/app/api/_services/workspace-engine.service'
import { EngineRequestError, EngineUnreachableError, getSandboxStatus } from '@/lib/engine/client'
import { failure, type ActionFailure } from '@/lib/i18n/action-error'
import type { SandboxStatus } from '@moldwright/contracts'

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const ENGINE_REFUSED_STATUSES = [HTTP_UNAUTHORIZED, HTTP_FORBIDDEN]

export async function getEngineSandboxStatusAction(): Promise<{ ok: true; status: SandboxStatus } | ActionFailure> {
    try {
        const ctx = await requireWorkspaceContext()
        const engine = await findWorkspaceEngine(ctx.workspace.id)
        if (!engine) return failure('noMachineYet')
        return { ok: true, status: await getSandboxStatus(engine.conn) }
    } catch (error) {
        if (error instanceof AuthorizationError) return failure(error.code, error.params)
        if (error instanceof EngineUnreachableError) return failure('workspaceMachineUnreachable')
        if (error instanceof EngineRequestError && ENGINE_REFUSED_STATUSES.includes(error.status)) return failure('notAuthorized')
        console.error('[engine-sandbox]', error)
        return failure('somethingWentWrong')
    }
}
