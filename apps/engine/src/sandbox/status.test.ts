import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'

const EXECUTABLE = 0o755
const dataRoot = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-'))
process.env.RERUN_DATA_DIR = dataRoot
delete process.env.RERUN_FS_EXTRA_ROOTS
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-bin-'))
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: EXECUTABLE })
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

function setAccounts(passwd: string, group: string) {
    writeFileSync(resolve(fakeBin, 'passwd'), passwd)
    writeFileSync(resolve(fakeBin, 'group'), group)
}

const { beforeEach, describe, expect, it, vi } = await import('vitest')
const { chmod, rm, symlink, writeFile } = await import('node:fs/promises')
const { sandboxStatusSchema } = await import('@moldwright/contracts')

type StatusModule = typeof import('./status.js')
type Selftest = NonNullable<NonNullable<Parameters<StatusModule['computeSandboxStatus']>[0]>['selftest']>
type SelftestResult = Awaited<ReturnType<Selftest>>
type FailureCode = Extract<SelftestResult, { passed: false }>['code']

const COWORKER_UID = 10002
const PERMISSIONS_VERSION = 10
const NEXT_SCHEMA = 2
const SECRET_MODE = 0o600
const READABLE_MODE = 0o644
const recordPath = resolve(dataRoot, 'sandbox-prepared.json')
const elsewhere = resolve(dataRoot, 'elsewhere.json')
const uid = process.getuid!()

const validRecord = () => ({ schema: 1, dataVersion: PERMISSIONS_VERSION, engineUid: uid, coworkerUid: COWORKER_UID, preparedAt: '2026-12-01T00:00:00.000Z', commit: null })

async function writeRecord(body: unknown, mode = SECRET_MODE) {
    await rm(recordPath, { force: true })
    await writeFile(recordPath, typeof body === 'string' ? body : JSON.stringify(body), { mode })
    await chmod(recordPath, mode)
}

const passing: Selftest = async () => ({ passed: true, output: [] })
const failing = (code: FailureCode): Selftest => async () => ({ passed: false, code, reason: `fake ${code}`, output: [] })

function checked(status: unknown) {
    const parsed = sandboxStatusSchema.parse(status)
    if (parsed.checkedAt !== null) expect(new Date(parsed.checkedAt).toISOString()).toBe(parsed.checkedAt)
    return parsed
}

let status: StatusModule

async function freshStatus(extraRoots?: string): Promise<StatusModule> {
    if (extraRoots === undefined) delete process.env.RERUN_FS_EXTRA_ROOTS
    else process.env.RERUN_FS_EXTRA_ROOTS = extraRoots
    vi.resetModules()
    return await import('./status.js')
}

beforeEach(async () => {
    setAccounts('coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n', 'coworker:x:10002:\n')
    await rm(recordPath, { force: true })
    await rm(elsewhere, { force: true })
    status = await freshStatus()
})

describe('sandboxStatus', () => {
    it('starts with a pending selftest and no check time', () => {
        expect(checked(status.sandboxStatus())).toEqual({ available: false, code: 'selftest_pending', reason: 'the sandbox selftest has not run', checkedAt: null })
    })
})

describe('computeSandboxStatus', () => {
    it('refuses a data dir that is not the sandbox data root', async () => {
        await writeRecord(validRecord())
        const selftest = vi.fn(passing)
        const result = checked(await status.computeSandboxStatus({ dataRoot: resolve(dataRoot, 'other'), selftest }))
        expect(result).toMatchObject({ available: false, code: 'data_dir_unsupported' })
        expect(result.available ? '' : result.reason).not.toContain(dataRoot)
        expect(selftest).not.toHaveBeenCalled()
        expect(status.sandboxStatus()).toEqual(result)
    })

    it.each([
        ['is the data dir', dataRoot],
        ['holds the data dir', resolve(dataRoot, '..')],
    ])('refuses an extra root that %s, naming no host path', async (_name, root) => {
        await writeRecord(validRecord())
        status = await freshStatus(root)
        const result = checked(await status.computeSandboxStatus({ dataRoot, selftest: passing }))
        expect(result).toMatchObject({ available: false, code: 'data_dir_unsupported' })
        expect(result.available ? '' : result.reason).not.toContain(dataRoot)
        expect(result.available ? '' : result.reason).not.toContain(root)
    })

    it('accepts an extra root beside the data dir', async () => {
        await writeRecord(validRecord())
        status = await freshStatus(mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-status-extra-')))
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest: passing }))).toEqual({ available: true, checkedAt: expect.any(String) })
    })

    it('needs the image coworker', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        await writeRecord(validRecord())
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest: passing }))).toMatchObject({ available: false, code: 'coworker_absent' })
    })

    it('needs the prepared record', async () => {
        const selftest = vi.fn(passing)
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest }))).toMatchObject({ available: false, code: 'permissions_not_prepared' })
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<[string, () => Promise<void>]>([
        ['another engine uid', () => writeRecord({ ...validRecord(), engineUid: uid + 1 })],
        ['another coworker uid', () => writeRecord({ ...validRecord(), coworkerUid: COWORKER_UID + 1 })],
        ['an older data version', () => writeRecord({ ...validRecord(), dataVersion: PERMISSIONS_VERSION - 1 })],
        ['another schema', () => writeRecord({ ...validRecord(), schema: NEXT_SCHEMA })],
        ['an extra key', () => writeRecord({ ...validRecord(), extra: true })],
        ['unparsable content', () => writeRecord('{ not json')],
        ['a mode others can read', () => writeRecord(validRecord(), READABLE_MODE)],
        [
            'a symlink to a valid record',
            async () => {
                await writeFile(elsewhere, JSON.stringify(validRecord()), { mode: SECRET_MODE })
                await rm(recordPath, { force: true })
                await symlink(elsewhere, recordPath)
            },
        ],
    ])('refuses a record with %s', async (_name, plant) => {
        await plant()
        const selftest = vi.fn(passing)
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest }))).toMatchObject({ available: false, code: 'permissions_not_prepared' })
        expect(selftest).not.toHaveBeenCalled()
    })

    it.each<FailureCode>(['launcher_refused', 'launcher_missing', 'selftest_failed'])('reports a selftest failing with %s under that code', async code => {
        await writeRecord(validRecord())
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest: failing(code) }))).toEqual({ available: false, code, reason: `fake ${code}`, checkedAt: expect.any(String) })
    })

    it('turns an unexpected throw into a failed selftest', async () => {
        await writeRecord(validRecord())
        const throwing: Selftest = async () => {
            throw new Error('probe vanished')
        }
        expect(checked(await status.computeSandboxStatus({ dataRoot, selftest: throwing }))).toEqual({ available: false, code: 'selftest_failed', reason: 'probe vanished', checkedAt: expect.any(String) })
    })

    it('is available when every check and the selftest pass', async () => {
        await writeRecord(validRecord())
        const result = checked(await status.computeSandboxStatus({ dataRoot, selftest: passing }))
        expect(result).toEqual({ available: true, checkedAt: expect.any(String) })
        expect(status.sandboxStatus()).toEqual(result)
    })

    it('reports a running selftest while it runs', async () => {
        await writeRecord(validRecord())
        let release: (() => void) | undefined
        const selftest = vi.fn<Selftest>(
            () =>
                new Promise(done => {
                    release = () => done({ passed: true, output: [] })
                }),
        )
        const running = { available: false, code: 'selftest_running', reason: 'the sandbox selftest is running', checkedAt: null }
        const pending = status.computeSandboxStatus({ dataRoot, selftest })
        expect(checked(status.sandboxStatus())).toEqual(running)
        await vi.waitFor(() => expect(selftest).toHaveBeenCalled())
        expect(checked(status.sandboxStatus())).toEqual(running)
        release!()
        expect(checked(await pending)).toEqual({ available: true, checkedAt: expect.any(String) })
    })
})

describe('sandboxStatusSchema', () => {
    it('keeps a null check time for the pending and running states only', () => {
        expect(() => sandboxStatusSchema.parse({ available: false, code: 'launcher_missing', reason: 'x', checkedAt: null })).toThrow()
        expect(() => sandboxStatusSchema.parse({ available: false, code: 'selftest_pending', reason: 'x', checkedAt: '2026-12-01T00:00:00.000Z' })).toThrow()
    })
})
