import { latestVersion } from '../db/ladder.js'
import { ensureAgentsIndex } from '../db/migrate.js'
import { reconcileConnections } from '../connections/migrate.js'
import { logger } from '../lib/logger.js'
import { refreshEverosClient } from '../tools/mcp-everos.js'
import { DATA_DIR_MIGRATIONS, type DataDirMigration } from './migrations.js'
import { prepareDataDirPermissions } from './permissions.js'
import { PERMISSIONS_DATA_VERSION, preparedRecordProblem } from './prepared-record.js'
import { readDataVersion, writeDataVersion } from './version.js'

export async function migrateDataDir(steps: DataDirMigration[] = DATA_DIR_MIGRATIONS): Promise<void> {
    const current = readDataVersion()
    const target = latestVersion(steps)
    if (current > target) {
        logger.warn({ current, target }, 'data-dir is newer than this engine, leaving it as is')
        return
    }
    for (const step of steps) {
        if (step.version <= current) continue
        await step.up()
        await writeDataVersion(step.version)
        logger.info({ step: step.id, version: step.version }, 'data-dir migrated')
    }
}

export async function prepareDataDir(): Promise<void> {
    const before = readDataVersion()
    await migrateDataDir()
    if (before >= PERMISSIONS_DATA_VERSION && (await preparedRecordProblem()) !== null) await prepareDataDirPermissions(readDataVersion())
    await ensureAgentsIndex()
    await reconcileConnections()
    await refreshEverosClient()
}
