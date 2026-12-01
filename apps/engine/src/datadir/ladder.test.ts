import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, resolve } from 'node:path'

const dataDir = mkdtempSync(resolve(tmpdir(), 'rerun-datadir-ladder-'))
process.env.RERUN_DATA_DIR = dataDir
const extraRoot = mkdtempSync(resolve(tmpdir(), 'rerun-datadir-extra-root-'))
process.env.RERUN_FS_EXTRA_ROOTS = extraRoot
const fakeBin = mkdtempSync(resolve(tmpdir(), 'rerun-datadir-fake-bin-'))
writeFileSync(resolve(fakeBin, 'getent'), `#!/bin/sh\nfile="${fakeBin}/$1"\nif [ -s "$file" ]; then cat "$file"; exit 0; fi\nexit 2\n`, { mode: 0o755 })
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`

function setAccounts(passwd: string, group: string) {
    writeFileSync(resolve(fakeBin, 'passwd'), passwd)
    writeFileSync(resolve(fakeBin, 'group'), group)
}

const { beforeEach, describe, expect, it } = await import('vitest')
const { chmod, link, mkdir, readFile, rm, stat, symlink, writeFile } = await import('node:fs/promises')
const { existsSync, readFileSync, readdirSync } = await import('node:fs')
const { execFileSync, spawnSync } = await import('node:child_process')
const { RERUN_CONNECTION_ID } = await import('@moldwright/contracts')
const { agentDataDbPath, agentDataDir, agentEnvPath, agentDir, agentsDir, boxPlanPath, codexAuthPath, codexGenerationsDir, codexHomeDir, configPath, connectionConfigPath, connectionDir, connectionEnvPath, connectionsDir, connectionsMigratedPath, dataVersionPath, dbPath, mcpDir, mcpPackagesDir, mcpPendingPath, mcpTokenPath, schedulesDir, sharedDir, sharedEnvPath, soulPath, systemDbPath, triggersDir, workspaceDir } = await import('../config/paths.js')
const { writeEnvFile, readEnvFile } = await import('../lib/env-file.js')
const { raw } = await import('../db/client.js')
const { buildCommit } = await import('../runtime/build-info.js')
const { listConnections, unloadConnection } = await import('../connections/registry.js')
const { DATA_DIR_MIGRATIONS, DATA_DIR_VERSION } = await import('./migrations.js')
const { migrateDataDir, prepareDataDir } = await import('./ladder.js')
const { readDataVersion, writeDataVersion } = await import('./version.js')

type Step = (typeof DATA_DIR_MIGRATIONS)[number]

function recorder(log: number[], fail?: number): Step[] {
    return [1, 2].map(version => ({
        version,
        id: `step-${version}`,
        up: async () => {
            if (version === fail) throw new Error(`step ${version} failed`)
            log.push(version)
        },
    }))
}

beforeEach(async () => {
    unloadConnection(RERUN_CONNECTION_ID)
    await rm(dataVersionPath(), { force: true })
    await rm(connectionsDir(), { recursive: true, force: true })
    await rm(agentsDir(), { recursive: true, force: true })
})

describe('migrateDataDir', () => {
    it('applies the steps a data-dir has not seen and records each one', async () => {
        const log: number[] = []
        await migrateDataDir(recorder(log))
        expect(log).toEqual([1, 2])
        const file = JSON.parse(await readFile(dataVersionPath(), 'utf8'))
        expect(file).toMatchObject({ version: 2, commit: buildCommit() })
    })

    it('does nothing on a data-dir already at the last step', async () => {
        await writeDataVersion(2)
        const log: number[] = []
        await migrateDataDir(recorder(log))
        expect(log).toEqual([])
    })

    it('stops at the last step that succeeded, and finishes on the next boot', async () => {
        const log: number[] = []
        await expect(migrateDataDir(recorder(log, 2))).rejects.toThrow('step 2 failed')
        expect(readDataVersion()).toBe(1)

        await migrateDataDir(recorder(log))
        expect(log).toEqual([1, 2])
        expect(readDataVersion()).toBe(2)
    })

    it('leaves a data-dir migrated by a newer engine as it is', async () => {
        await writeDataVersion(7)
        const log: number[] = []
        await migrateDataDir(recorder(log))
        expect(log).toEqual([])
        expect(readDataVersion()).toBe(7)
    })

    it('reads an unreadable version file as v0', async () => {
        await writeFile(dataVersionPath(), 'not json', 'utf8')
        expect(readDataVersion()).toBe(0)
    })
})

describe('a data-dir from before the ladder', () => {
    it('catches up to the current version', async () => {
        await mkdir(agentDir('alpha'), { recursive: true })
        await writeFile(configPath('alpha'), JSON.stringify({ name: 'alpha', provider: 'anthropic' }), 'utf8')
        await writeEnvFile(agentEnvPath('alpha'), { ANTHROPIC_API_KEY: 'k', MY_VAR: 'kept' })
        await raw().execute('CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY)')

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(connectionsMigratedPath())).toBe(true)
        expect(await readEnvFile(agentEnvPath('alpha'))).toEqual({ MY_VAR: 'kept' })
        const tables = (await raw().execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map(r => String(r.name))
        expect(tables).toContain('agents')
        expect(tables).not.toContain('runs')
        expect((await listConnections()).map(c => c.config.provider).sort()).toEqual(['anthropic', 'rerun'])
    })

    it('recreates the agents index on a migrated data-dir that lost it, without replaying the ladder', async () => {
        await writeDataVersion(DATA_DIR_VERSION)
        await raw().execute('DROP TABLE IF EXISTS agents')

        await prepareDataDir()

        const tables = (await raw().execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map(r => String(r.name))
        expect(tables).toContain('agents')
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(connectionsMigratedPath())).toBe(false)
    })

    it('takes a box that already folded its keys to v1 without touching them', async () => {
        await mkdir(connectionsDir(), { recursive: true })
        await writeFile(connectionsMigratedPath(), '2026-01-01T00:00:00.000Z\n', 'utf8')
        await mkdir(agentDir('alpha'), { recursive: true })
        await writeFile(configPath('alpha'), JSON.stringify({ name: 'alpha', provider: 'anthropic' }), 'utf8')
        await writeEnvFile(agentEnvPath('alpha'), { ANTHROPIC_API_KEY: 'k' })

        await prepareDataDir()

        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(await readEnvFile(agentEnvPath('alpha'))).toEqual({ ANTHROPIC_API_KEY: 'k' })
    })
})

describe('v1 to v2: box-plan', () => {
    const boxPlan = DATA_DIR_MIGRATIONS.find(s => s.id === 'box-plan')!

    it('writes an unrestricted plan on a box the hub never told', async () => {
        await rm(boxPlanPath(), { force: true })
        await writeDataVersion(1)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(JSON.parse(await readFile(boxPlanPath(), 'utf8'))).toEqual({ premiumModels: true })
    })

    it('keeps the plan the hub already pushed, and replays without harm', async () => {
        await writeFile(boxPlanPath(), JSON.stringify({ premiumModels: false }), 'utf8')
        await boxPlan.up()
        await boxPlan.up()
        expect(JSON.parse(await readFile(boxPlanPath(), 'utf8'))).toEqual({ premiumModels: false })
    })
})

describe('v2 to v3: mcp-packages', () => {
    const mcpPackages = DATA_DIR_MIGRATIONS.find(s => s.id === 'mcp-packages')!

    it('creates the folder the npx packages are installed in', async () => {
        await rm(mcpPackagesDir(), { recursive: true, force: true })
        await writeDataVersion(2)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(existsSync(mcpPackagesDir())).toBe(true)
    })

    it('keeps what is already installed, and replays without harm', async () => {
        await mkdir(resolve(mcpPackagesDir(), 'abc'), { recursive: true })
        await writeFile(resolve(mcpPackagesDir(), 'abc', 'current.json'), '{}', 'utf8')
        await mcpPackages.up()
        await mcpPackages.up()
        expect(await readFile(resolve(mcpPackagesDir(), 'abc', 'current.json'), 'utf8')).toBe('{}')
    })
})

describe('v3 to v4: secret-file-modes', () => {
    const secretModes = DATA_DIR_MIGRATIONS.find(s => s.id === 'secret-file-modes')!
    const mode = async (path: string) => (await stat(path)).mode & 0o777

    async function writeWithMode(path: string, fileMode: number) {
        await writeFile(path, '{}', 'utf8')
        await chmod(path, fileMode)
    }

    async function legacyAgent(id: string) {
        await mkdir(mcpDir(id), { recursive: true })
        await chmod(mcpDir(id), 0o755)
        await writeWithMode(configPath(id), 0o644)
        await writeWithMode(mcpTokenPath(id, 'srv'), 0o644)
        await writeWithMode(mcpPendingPath(id, 'srv'), 0o644)
    }

    it('closes config.json and the mcp folder to other users, from v3', async () => {
        await legacyAgent('alpha')
        await writeDataVersion(3)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(await mode(configPath('alpha'))).toBe(0o600)
        expect(await mode(mcpDir('alpha'))).toBe(0o700)
        expect(await mode(mcpTokenPath('alpha', 'srv'))).toBe(0o600)
        expect(await mode(mcpPendingPath('alpha', 'srv'))).toBe(0o600)
    })

    it('replays without harm', async () => {
        await legacyAgent('beta')
        await secretModes.up()
        await secretModes.up()
        expect(await mode(configPath('beta'))).toBe(0o600)
        expect(await mode(mcpDir('beta'))).toBe(0o700)
        expect(await mode(mcpTokenPath('beta', 'srv'))).toBe(0o600)
    })

    it('does nothing on a data-dir without agents', async () => {
        await expect(secretModes.up()).resolves.toBeUndefined()
        expect(existsSync(agentsDir())).toBe(false)
    })

    it('leaves an agent without an mcp folder as it is, and skips what is not an agent folder', async () => {
        await mkdir(agentDir('gamma'), { recursive: true })
        await writeWithMode(configPath('gamma'), 0o644)
        await writeWithMode(resolve(agentsDir(), 'stray.json'), 0o644)
        await secretModes.up()
        expect(await mode(configPath('gamma'))).toBe(0o600)
        expect(existsSync(mcpDir('gamma'))).toBe(false)
        expect(await mode(resolve(agentsDir(), 'stray.json'))).toBe(0o644)
    })

    it('touches only the json files of mcp/, never what a link points to', async () => {
        await legacyAgent('delta')
        await writeWithMode(resolve(mcpDir('delta'), 'notes.txt'), 0o644)
        const elsewhere = resolve(dataDir, 'elsewhere.json')
        await writeWithMode(elsewhere, 0o644)
        await symlink(elsewhere, mcpTokenPath('delta', 'linked'))
        await secretModes.up()
        expect(await mode(mcpTokenPath('delta', 'srv'))).toBe(0o600)
        expect(await mode(resolve(mcpDir('delta'), 'notes.txt'))).toBe(0o644)
        expect(await mode(elsewhere)).toBe(0o644)
    })
})

describe('v4 to v5: connection-file-modes', () => {
    const mode = async (path: string) => (await stat(path)).mode & 0o777

    async function legacyConnection(id: string) {
        await mkdir(codexHomeDir(id), { recursive: true })
        await chmod(connectionDir(id), 0o755)
        await chmod(codexHomeDir(id), 0o755)
        for (const path of [connectionConfigPath(id), connectionEnvPath(id), codexAuthPath(id)]) {
            await writeFile(path, '{}', 'utf8')
            await chmod(path, 0o644)
        }
    }

    it('closes connection folders, connection.json, .env and codex auth to other users, from v4', async () => {
        await legacyConnection('openai-1')
        await writeDataVersion(4)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(await mode(connectionDir('openai-1'))).toBe(0o700)
        expect(await mode(connectionConfigPath('openai-1'))).toBe(0o600)
        expect(await mode(connectionEnvPath('openai-1'))).toBe(0o600)
        expect(await mode(codexHomeDir('openai-1'))).toBe(0o700)
        expect(await mode(codexAuthPath('openai-1'))).toBe(0o600)
    })

    it('replays without harm and skips a connection without codex files', async () => {
        const step = DATA_DIR_MIGRATIONS.find(s => s.id === 'connection-file-modes')!
        await mkdir(connectionDir('plain'), { recursive: true })
        await writeFile(connectionConfigPath('plain'), '{}', 'utf8')
        await chmod(connectionConfigPath('plain'), 0o644)
        await step.up()
        await step.up()
        expect(await mode(connectionConfigPath('plain'))).toBe(0o600)
        expect(existsSync(codexHomeDir('plain'))).toBe(false)
    })
})

describe('v5 to v6: everos-direct', () => {
    const repo = resolve(import.meta.dirname, '../../../..')
    const direct = JSON.parse(readFileSync(resolve(repo, 'deploy/vps/everos-mcp.json'), 'utf8'))

    it('rewrites a wrapper everos server to the direct definition once, and no shipped definition keeps the wrapper or its token file', async () => {
        await mkdir(agentDir('boss'), { recursive: true })
        const other = { name: 'other', command: 'node', args: ['x.js'], env: {}, headers: {} }
        await writeFile(configPath('boss'), JSON.stringify({ name: 'boss', mcpServers: [{ name: 'everos', command: '/data/tools/bin/everos-mcp', args: [], env: {}, headers: {} }, other] }), 'utf8')
        await writeDataVersion(5)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        const migrated = await readFile(configPath('boss'), 'utf8')
        expect(JSON.parse(migrated)).toEqual({ name: 'boss', mcpServers: [direct, other] })
        await DATA_DIR_MIGRATIONS.find(s => s.id === 'everos-direct')!.up()
        expect(await readFile(configPath('boss'), 'utf8')).toBe(migrated)
        const shipped = [readFileSync(resolve(repo, 'supabase/seed.sql'), 'utf8'), ...readdirSync(resolve(repo, 'deploy/vps')).filter(f => f.endsWith('.json')).map(f => readFileSync(resolve(repo, 'deploy/vps', f), 'utf8'))]
        expect(shipped.filter(text => text.includes('/data/tools/bin/everos-mcp') || text.includes('everos/token'))).toEqual([])
    })

    it('keeps the owner tools allowlist on the server it rewrites', async () => {
        await mkdir(agentDir('boss'), { recursive: true })
        await writeFile(configPath('boss'), JSON.stringify({ name: 'boss', mcpServers: [{ name: 'everos', command: '/data/tools/bin/everos-mcp', args: [], env: {}, headers: {}, tools: ['memory_search'] }] }), 'utf8')
        await DATA_DIR_MIGRATIONS.find(s => s.id === 'everos-direct')!.up()
        expect(JSON.parse(await readFile(configPath('boss'), 'utf8')).mcpServers).toEqual([{ ...direct, tools: ['memory_search'] }])
    })
})

it('upgrades a v8 Codex home without moving the installed CLI credentials', async () => {
    await mkdir(codexHomeDir('fixture'), { recursive: true })
    await writeFile(codexAuthPath('fixture'), 'fixture')
    await writeDataVersion(8)
    await migrateDataDir()
    await DATA_DIR_MIGRATIONS.find(s => s.id === 'codex-credential-homes')!.up()
    expect(readDataVersion()).toBe(DATA_DIR_VERSION)
    expect((await stat(codexGenerationsDir('fixture'))).mode & 0o777).toBe(0o700)
    expect(await readFile(codexAuthPath('fixture'), 'utf8')).toBe('fixture')
})

describe('v6 to v7: everos-shared-allowlist', () => {
    it('creates the allowlist table with no rows', async () => {
        await writeDataVersion(6)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        expect(DATA_DIR_MIGRATIONS.some(s => s.id === 'everos-shared-allowlist' && s.version === 7)).toBe(true)
        const names = (await raw().execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'everos_shared_allowlist'")).rows
        expect(names).toHaveLength(1)
        const rows = (await raw().execute('SELECT agent_id FROM everos_shared_allowlist')).rows
        expect(rows).toHaveLength(0)
    })
})

describe('v7 to v8: bus-tables', () => {
    it('creates the empty bus tables and replays without harm', async () => {
        await writeDataVersion(7)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        await DATA_DIR_MIGRATIONS.find(s => s.id === 'bus-tables' && s.version === 8)!.up()
        const names = (await raw().execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bus_%' ORDER BY name")).rows.map(r => String(r.name))
        expect(names).toEqual(['bus_deliveries', 'bus_events', 'bus_flags', 'bus_heartbeat', 'bus_messages', 'bus_wakes'])
        expect((await raw().execute('SELECT COUNT(*) AS n FROM bus_messages')).rows[0].n).toBe(0)
    })
})

describe('v9 to v10: data-dir-permissions', () => {
    const uid = process.getuid!()
    const aclTools = spawnSync('getfacl', ['--version']).status === 0
    const groupSettable = uid === 0 || process.getgroups!().includes(10002)
    const mode = async (path: string) => (await stat(path)).mode & 0o7777
    const generation = '0b5c3f9e-1d2a-4c3b-8a7e-123456789abc'
    const engineKey = resolve(dataDir, 'engine.key')
    const toolToken = resolve(dataDir, 'tools', 'factory', 'token')
    const hardlinks = () => [resolve(workspaceDir('alpha'), 'hl-shared.env'), resolve(sharedDir(), 'hl-engine.key'), resolve(extraRoot, 'hl-shared.env')]
    const sandboxEntry = (entry: string) => entry.startsWith('user:10002') || entry.startsWith('default:user:10002')

    beforeEach(() => {
        setAccounts('coworker:x:10002:10002::/nonexistent:/usr/sbin/nologin\n', 'coworker:x:10002:\n')
    })

    async function looseFile(path: string, content = '{}', fileMode = 0o644) {
        await mkdir(resolve(path, '..'), { recursive: true })
        await writeFile(path, content, 'utf8')
        await chmod(path, fileMode)
    }

    async function looseDir(path: string) {
        await mkdir(path, { recursive: true })
        await chmod(path, 0o755)
    }

    async function looseDataDir(withCodexHomes: boolean) {
        await raw().execute('SELECT 1')
        await chmod(dbPath(), 0o644)
        await looseFile(sharedEnvPath(), 'A=1\n')
        await looseFile(engineKey, 'key')
        await looseFile(toolToken, 'token')
        await looseDir(connectionsDir())
        await looseFile(resolve(connectionsDir(), 'default.json'))
        await looseDir(codexHomeDir('openai-1'))
        await chmod(connectionDir('openai-1'), 0o755)
        for (const path of [connectionConfigPath('openai-1'), connectionEnvPath('openai-1'), codexAuthPath('openai-1')]) await looseFile(path)
        if (withCodexHomes) {
            await looseDir(codexHomeDir('openai-1', generation))
            await chmod(codexGenerationsDir('openai-1'), 0o755)
            await looseFile(codexAuthPath('openai-1', generation))
        }
        await looseFile(configPath('alpha'), JSON.stringify({ name: 'alpha' }))
        await looseFile(agentEnvPath('alpha'), 'B=2\n')
        await looseFile(soulPath('alpha'), '# alpha\n')
        await looseFile(agentDataDbPath('alpha'), '')
        await looseFile(systemDbPath('alpha'), '')
        await looseFile(resolve(mcpDir('alpha'), 'srv.json'))
        for (const dir of [agentDataDir('alpha'), triggersDir('alpha'), schedulesDir('alpha'), mcpDir('alpha'), resolve(workspaceDir('alpha'), 'sub'), workspaceDir('alpha'), agentDir('alpha'), agentsDir(), dataDir]) await looseDir(dir)
        await looseFile(resolve(workspaceDir('alpha'), 'notes.md'), 'notes', 0o600)
        await rm(sharedDir(), { recursive: true, force: true })
        await looseDir(sharedDir())
        await looseFile(resolve(sharedDir(), 'shared.md'), 'shared')
        await rm(extraRoot, { recursive: true, force: true })
        await looseDir(extraRoot)
        await looseFile(resolve(extraRoot, 'extra.md'), 'extra')
        const [workspaceLink, sharedLink, extraLink] = hardlinks()
        await link(sharedEnvPath(), workspaceLink!)
        await link(engineKey, sharedLink!)
        await link(sharedEnvPath(), extraLink!)
    }

    function aclEntries(path: string): string[] {
        return execFileSync('getfacl', ['-p', '-n', path], { encoding: 'utf8' }).split('\n').map(line => line.split(/\s/)[0]!)
    }

    async function expectSecretsClosed(withCodexHomes: boolean) {
        for (const path of [dbPath(), sharedEnvPath(), engineKey, toolToken, resolve(connectionsDir(), 'default.json'), connectionConfigPath('openai-1'), connectionEnvPath('openai-1'), codexAuthPath('openai-1')]) expect(await mode(path), path).toBe(0o600)
        for (const path of [`${dbPath()}-wal`, `${dbPath()}-shm`]) if (existsSync(path)) expect(await mode(path), path).toBe(0o600)
        for (const path of [connectionsDir(), connectionDir('openai-1'), codexHomeDir('openai-1')]) expect(await mode(path), path).toBe(0o700)
        if (withCodexHomes) {
            expect(await mode(codexGenerationsDir('openai-1'))).toBe(0o700)
            expect(await mode(codexHomeDir('openai-1', generation))).toBe(0o700)
            expect(await mode(codexAuthPath('openai-1', generation))).toBe(0o600)
        }
        for (const path of [dataDir, agentsDir(), agentDir('alpha')]) expect(await mode(path), path).toBe(0o711)
        for (const path of [agentEnvPath('alpha'), configPath('alpha'), soulPath('alpha'), agentDataDbPath('alpha'), systemDbPath('alpha'), resolve(mcpDir('alpha'), 'srv.json')]) expect(await mode(path), path).toBe(0o600)
        for (const path of [agentDataDir('alpha'), triggersDir('alpha'), schedulesDir('alpha'), mcpDir('alpha')]) expect(await mode(path), path).toBe(0o700)
        if (!aclTools) return
        for (const path of [sharedEnvPath(), engineKey]) {
            const entries = aclEntries(path)
            expect(entries.filter(sandboxEntry), path).toEqual([])
            expect(entries.filter(entry => entry.startsWith('mask::')), path).toEqual([])
        }
        for (const path of hardlinks()) expect(aclEntries(path).filter(sandboxEntry), path).toEqual([])
    }

    async function expectLockedDown(withCodexHomes: boolean) {
        await expectSecretsClosed(withCodexHomes)
        const roots = [workspaceDir('alpha'), sharedDir(), extraRoot]
        for (const root of roots) expect(await mode(root), root).toBe(0o2770)
        if (groupSettable) for (const root of roots) expect((await stat(root)).gid, root).toBe(10002)
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        for (const root of roots) expect(aclEntries(root)).toEqual(expect.arrayContaining([`user:${uid}:rwx`, 'user:10002:rwx', `default:user:${uid}:rwx`, 'default:user:10002:rwx']))
        for (const file of [resolve(workspaceDir('alpha'), 'notes.md'), resolve(extraRoot, 'extra.md')]) expect(aclEntries(file)).toEqual(expect.arrayContaining([`user:${uid}:rw-`, 'user:10002:rw-']))
        expect(aclEntries(resolve(workspaceDir('alpha'), 'sub'))).toContain('default:user:10002:rwx')
    }

    async function expectStepReplays(withCodexHomes: boolean) {
        const step = DATA_DIR_MIGRATIONS.find(s => s.id === 'data-dir-permissions')
        expect(step).toBeDefined()
        await step!.up()
        await expectLockedDown(withCodexHomes)
    }

    it('locks secrets down and opens the shared roots to the coworker, from v5, and replays without harm', async () => {
        await looseDataDir(false)
        await writeDataVersion(5)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        await expectLockedDown(false)
        await expectStepReplays(false)
    })

    it('also locks the Codex credential homes down, from v9, and replays without harm', async () => {
        await looseDataDir(true)
        await writeDataVersion(9)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        await expectLockedDown(true)
        await expectStepReplays(true)
    })

    it('grants nothing to a uid 10002 that is not the image coworker, and still reaches v10', async () => {
        setAccounts('alice:x:10002:10002::/home/alice:/bin/bash\n', 'alice:x:10002:\n')
        await looseDataDir(true)
        await writeDataVersion(9)
        await migrateDataDir()
        expect(readDataVersion()).toBe(DATA_DIR_VERSION)
        await expectSecretsClosed(true)
        const roots = [workspaceDir('alpha'), sharedDir(), extraRoot]
        for (const root of roots) expect(await mode(root), root).toBe(0o755)
        if (process.env.CI) expect(aclTools).toBe(true)
        if (!aclTools) return
        for (const path of [...roots, resolve(workspaceDir('alpha'), 'notes.md'), resolve(workspaceDir('alpha'), 'sub'), resolve(extraRoot, 'extra.md')]) expect(aclEntries(path).filter(sandboxEntry), path).toEqual([])
    })
})

describe('data-dir ladder', () => {
    it('numbers its steps from 1 without gaps', () => {
        expect(DATA_DIR_MIGRATIONS.map(s => s.version)).toEqual(DATA_DIR_MIGRATIONS.map((_, i) => i + 1))
        expect(new Set(DATA_DIR_MIGRATIONS.map(s => s.id)).size).toBe(DATA_DIR_MIGRATIONS.length)
    })

    it('keeps every shipped step', () => {
        expect(DATA_DIR_MIGRATIONS.map(s => [s.version, s.id])).toMatchInlineSnapshot(`
          [
            [
              1,
              "baseline",
            ],
            [
              2,
              "box-plan",
            ],
            [
              3,
              "mcp-packages",
            ],
            [
              4,
              "secret-file-modes",
            ],
            [
              5,
              "connection-file-modes",
            ],
            [
              6,
              "everos-direct",
            ],
            [
              7,
              "everos-shared-allowlist",
            ],
            [
              8,
              "bus-tables",
            ],
            [
              9,
              "codex-credential-homes",
            ],
            [
              10,
              "data-dir-permissions",
            ],
          ]
        `)
    })
})
