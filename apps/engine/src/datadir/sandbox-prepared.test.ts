import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { vi } from 'vitest'

const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-prepared-'))
process.env.RERUN_DATA_DIR = dataDir
delete process.env.RERUN_FS_EXTRA_ROOTS
const EXECUTABLE = 0o755
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-prepared-bin-'))
const realSetfacl = spawnSync('sh', ['-c', 'command -v setfacl'], { encoding: 'utf8' }).stdout.trim() || resolve(fakeBin, 'missing-setfacl')
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: EXECUTABLE })
writeFileSync(resolve(fakeBin, 'setfacl'), `#!/bin/sh\nflag="${fakeBin}/setfacl-fail"\nif [ -f "$flag" ]; then\n    target=$(cat "$flag")\n    for arg in "$@"; do\n        if [ "$arg" = "$target" ]; then exit 1; fi\n    done\nfi\nexec '${realSetfacl}' "$@"\n`, { mode: EXECUTABLE })
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

vi.mock('node:fs/promises', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs/promises')>()), lchown: async () => {} }))

function setAccounts(passwd: string, group: string) {
    writeFileSync(resolve(fakeBin, 'passwd'), passwd)
    writeFileSync(resolve(fakeBin, 'group'), group)
}

const { beforeEach, describe, expect, it } = await import('vitest')
const { lstat, mkdir, readFile, rm, writeFile } = await import('node:fs/promises')
const { existsSync } = await import('node:fs')
const { agentsDir, configPath, dataVersionPath, sharedDir, sharedEnvPath, workspaceDir } = await import('../config/paths.js')
const { raw } = await import('../db/client.js')
const { buildCommit } = await import('../runtime/build-info.js')
const { prepareDataDir } = await import('./ladder.js')
const { DATA_DIR_VERSION } = await import('./migrations.js')
const { readDataVersion, writeDataVersion } = await import('./version.js')
const { restoreFinalizeCommand } = await import('../cli/commands/restore-finalize.js')

const COWORKER_UID = 10002
const PERMISSIONS_VERSION = 10
const PREVIOUS_VERSION = 9
const SECRET_MODE = 0o600
const MODE_BITS = 0o777
const recordPath = resolve(dataDir, 'sandbox-prepared.json')
const failFlag = resolve(fakeBin, 'setfacl-fail')
const workspaceFile = resolve(workspaceDir('alpha'), 'notes.md')
const aclTools = spawnSync('getfacl', ['--version']).status === 0
const uid = process.getuid!()

const staleRecord = () => ({ schema: 1, dataVersion: PERMISSIONS_VERSION, engineUid: uid, coworkerUid: COWORKER_UID, preparedAt: '2026-11-01T00:00:00.000Z', commit: null })

async function writeStaleRecord() {
    await writeFile(recordPath, JSON.stringify(staleRecord()), { mode: SECRET_MODE })
}

async function smallDataDir(version: number) {
    await raw().execute('SELECT 1')
    await writeFile(sharedEnvPath(), 'A=1\n', 'utf8')
    await writeFile(resolve(dataDir, 'engine.key'), 'key', 'utf8')
    await mkdir(workspaceDir('alpha'), { recursive: true })
    await writeFile(configPath('alpha'), JSON.stringify({ name: 'alpha' }), 'utf8')
    await writeFile(workspaceFile, 'notes', 'utf8')
    await mkdir(sharedDir(), { recursive: true })
    await writeDataVersion(version)
}

function failSetfaclOn(path: string) {
    writeFileSync(failFlag, path)
}

beforeEach(async () => {
    setAccounts('coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n', 'coworker:x:10002:\n')
    await rm(failFlag, { force: true })
    await rm(recordPath, { force: true })
    await rm(dataVersionPath(), { force: true })
    await rm(agentsDir(), { recursive: true, force: true })
})

describe('the sandbox-prepared record', () => {
    it('is written by a clean v9 to v10 run, owned by the engine and private', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await smallDataDir(PREVIOUS_VERSION)

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(recordPath)).toBe(true)
        const info = await lstat(recordPath)
        expect(info.isFile()).toBe(true)
        expect(info.mode & MODE_BITS).toBe(SECRET_MODE)
        expect(info.uid).toBe(uid)
        const record = JSON.parse(await readFile(recordPath, 'utf8')) as Record<string, unknown>
        expect(Object.keys(record).sort()).toEqual(['commit', 'coworkerUid', 'dataVersion', 'engineUid', 'preparedAt', 'schema'])
        expect(record).toEqual({ schema: 1, dataVersion: PERMISSIONS_VERSION, engineUid: uid, coworkerUid: COWORKER_UID, preparedAt: expect.any(String), commit: buildCommit() })
        expect(new Date(record.preparedAt as string).toISOString()).toBe(record.preparedAt)
    })

    it('is not written when one access-list call fails, and the data-dir still reaches v10', async () => {
        await smallDataDir(PREVIOUS_VERSION)
        failSetfaclOn(workspaceFile)

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(recordPath)).toBe(false)
    })

    it('is not written when uid 10002 is not the image coworker', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        await smallDataDir(PREVIOUS_VERSION)

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(recordPath)).toBe(false)
    })

    it('is earned again at boot by a data-dir already at v10 without one, with no version bump', async () => {
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        await smallDataDir(PERMISSIONS_VERSION)

        await prepareDataDir()

        expect(readDataVersion()).toBe(PERMISSIONS_VERSION)
        expect(existsSync(recordPath)).toBe(true)
        expect(JSON.parse(await readFile(recordPath, 'utf8'))).toMatchObject({ schema: 1, dataVersion: PERMISSIONS_VERSION, engineUid: uid, coworkerUid: COWORKER_UID })
    })

    it('is removed by a v10 run that ends unclean', async () => {
        await smallDataDir(PREVIOUS_VERSION)
        await writeStaleRecord()
        failSetfaclOn(workspaceFile)

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(recordPath)).toBe(false)
    })

    it('is removed by restore-finalize before the data-dir is prepared', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        await smallDataDir(PERMISSIONS_VERSION)
        await writeStaleRecord()
        const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            await restoreFinalizeCommand()
        } finally {
            write.mockRestore()
        }

        expect(existsSync(recordPath)).toBe(false)
    })
})
