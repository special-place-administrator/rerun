import { lstat, readdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { forgetCodexThreadsOf } from '../agents/codex-threads.js'
import { codexAuthPath, codexGenerationsDir, codexHomeDir } from '../config/paths.js'
import { logger } from '../lib/logger.js'
import { activeRunCount } from '../runtime/run-control.js'
import { listConnectionIds, loadConnectionFromDisk } from './loader.js'
import { withConnectionLock } from './lock.js'

const SWEEP_INTERVAL_MS = 86_400_000

const SESSION_DIRS = ['sessions', 'archived_sessions']

const SQLITE_FILE = /\.sqlite(-wal|-shm)?$/

let lastSweepAt = 0

export async function sweepCodexHome(connectionId: string): Promise<void> {
    const { codexGeneration } = await loadConnectionFromDisk(connectionId)
    const current = codexHomeDir(connectionId, codexGeneration)
    forgetCodexThreadsOf(connectionId)
    if (codexGeneration) {
        const parent = codexGenerationsDir(connectionId)
        if ((await lstat(parent).catch(() => null))?.isDirectory()) {
            for (const entry of await readdir(parent, { withFileTypes: true })) {
                if (entry.isDirectory() && entry.name !== codexGeneration) await rm(codexHomeDir(connectionId, entry.name), { recursive: true, force: true })
            }
        }
        if ((await lstat(codexHomeDir(connectionId)).catch(() => null))?.isDirectory()) await rm(codexAuthPath(connectionId), { force: true })
    }
    await sweepSessions(current)
}

async function sweepSessions(home: string): Promise<void> {
    if (!(await lstat(home).catch(() => null))?.isDirectory()) return
    for (const dir of SESSION_DIRS) await rm(resolve(home, dir), { recursive: true, force: true })
    const entries = await readdir(home, { withFileTypes: true })
    for (const entry of entries) {
        if (entry.isFile() && SQLITE_FILE.test(entry.name)) await rm(resolve(home, entry.name), { force: true })
    }
}

export async function sweepCodexHomesIfDue(): Promise<void> {
    const now = Date.now()
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return
    if (activeRunCount() > 0) return
    lastSweepAt = now
    for (const id of await listConnectionIds()) {
        await withConnectionLock(id, () => sweepCodexHome(id)).catch(err => logger.warn({ connection: id, err: String(err) }, 'codex home sweep failed'))
    }
}
