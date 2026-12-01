import { resolve } from 'node:path'
import type { SandboxStatus } from '@moldwright/contracts'
import { dataDir } from '../config/paths.js'
import { nowIso } from '../lib/ids.js'
import { configuredExtraRoots } from '../tools/builtin/filesystem.js'
import { imageCoworkerPresent } from '../datadir/coworker-user.js'
import { containsPath } from '../datadir/permissions.js'
import { preparedRecordProblem } from '../datadir/prepared-record.js'
import { runSandboxSelftest } from './selftest.js'

type CheckedUnavailable = Extract<SandboxStatus, { available: false; checkedAt: string }>

const SANDBOX_DATA_ROOT = '/data'

let status: SandboxStatus = { available: false, code: 'selftest_pending', reason: 'the sandbox selftest has not run', checkedAt: null }

export const sandboxStatus = (): SandboxStatus => status

const unavailable = (code: CheckedUnavailable['code'], reason: string): CheckedUnavailable => ({ available: false, code, reason, checkedAt: nowIso() })

async function checkSandbox(dataRoot: string, selftest: typeof runSandboxSelftest): Promise<SandboxStatus> {
    const current = dataDir()
    if (current !== dataRoot) return unavailable('data_dir_unsupported', `the data dir is ${current}, the sandbox needs ${dataRoot}`)
    const holder = configuredExtraRoots().find(root => containsPath(root, resolve(current)))
    if (holder) return unavailable('data_dir_unsupported', `the extra root ${holder} holds the data dir`)
    if (!(await imageCoworkerPresent())) return unavailable('coworker_absent', 'the image coworker user is absent')
    const problem = await preparedRecordProblem()
    if (problem !== null) return unavailable('permissions_not_prepared', problem)
    const result = await selftest()
    if (!result.passed) return unavailable(result.code, result.reason)
    return { available: true, checkedAt: nowIso() }
}

export async function computeSandboxStatus({ dataRoot = SANDBOX_DATA_ROOT, selftest = runSandboxSelftest }: { dataRoot?: string; selftest?: typeof runSandboxSelftest } = {}): Promise<SandboxStatus> {
    status = { available: false, code: 'selftest_running', reason: 'the sandbox selftest is running', checkedAt: null }
    status = await checkSandbox(dataRoot, selftest).catch((err: unknown) => unavailable('selftest_failed', err instanceof Error ? err.message : String(err)))
    return status
}
