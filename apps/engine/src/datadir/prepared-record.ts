import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { z } from 'zod'
import { dataDir, sandboxPreparedPath } from '../config/paths.js'
import { buildCommit } from '../runtime/build-info.js'
import { nowIso } from '../lib/ids.js'
import { COWORKER_UID, engineUid } from './coworker-user.js'

export const PERMISSIONS_DATA_VERSION = 10
const RECORD_SCHEMA = 1
const RECORD_MODE = 0o600
const GROUP_AND_OTHER_BITS = 0o077
const JSON_INDENT = 4

const preparedRecordSchema = z
    .object({
        schema: z.number().int(),
        dataVersion: z.number().int(),
        engineUid: z.number().int(),
        coworkerUid: z.number().int(),
        preparedAt: z.iso.datetime(),
        commit: z.string().nullable(),
    })
    .strict()

type PreparedRecord = z.infer<typeof preparedRecordSchema>

export async function removePreparedRecord(): Promise<void> {
    await rm(sandboxPreparedPath(), { force: true })
}

async function syncDataDir(): Promise<void> {
    const dir = await open(dataDir(), 'r')
    try {
        await dir.sync()
    } finally {
        await dir.close()
    }
}

export async function writePreparedRecord(dataVersion: number): Promise<void> {
    const target = sandboxPreparedPath()
    const tmp = `${target}.tmp`
    const record: PreparedRecord = { schema: RECORD_SCHEMA, dataVersion, engineUid: engineUid(), coworkerUid: COWORKER_UID, preparedAt: nowIso(), commit: buildCommit() }
    await rm(tmp, { force: true })
    const handle = await open(tmp, 'wx', RECORD_MODE)
    try {
        await handle.writeFile(`${JSON.stringify(record, null, JSON_INDENT)}\n`, 'utf8')
        await handle.chmod(RECORD_MODE)
        await handle.sync()
    } finally {
        await handle.close()
    }
    await rename(tmp, target)
    await syncDataDir()
}

async function readRecord(path: string): Promise<unknown> {
    try {
        return JSON.parse(await readFile(path, 'utf8'))
    } catch {
        return undefined
    }
}

export async function preparedRecordProblem(): Promise<string | null> {
    const path = sandboxPreparedPath()
    const info = await lstat(path).catch(() => null)
    if (!info) return 'the prepared record is missing'
    if (!info.isFile()) return 'the prepared record is not a regular file'
    if (info.uid !== process.getuid?.()) return 'the prepared record is not owned by the engine user'
    if ((info.mode & GROUP_AND_OTHER_BITS) !== 0) return 'the prepared record is open to other users'
    const body = await readRecord(path)
    if (body === undefined) return 'the prepared record does not parse'
    const parsed = preparedRecordSchema.safeParse(body)
    if (!parsed.success) return 'the prepared record does not match its schema'
    if (parsed.data.schema !== RECORD_SCHEMA) return 'the prepared record has another schema version'
    if (parsed.data.dataVersion < PERMISSIONS_DATA_VERSION) return `the prepared record predates data version ${PERMISSIONS_DATA_VERSION}`
    if (parsed.data.engineUid !== engineUid()) return 'the prepared record names another engine user'
    if (parsed.data.coworkerUid !== COWORKER_UID) return 'the prepared record names another coworker user'
    return null
}
