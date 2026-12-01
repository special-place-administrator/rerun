import { execFile } from 'node:child_process'
import { chmod, lchown, lstat, readdir, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { agentDataDbPath, agentDataDir, agentDir, agentEnvPath, agentsDir, codexAuthPath, codexGenerationsDir, codexHomeDir, configPath, connectionConfigPath, connectionDir, connectionEnvPath, connectionsDir, dataDir, dbPath, engineKeyPath, isPathSegment, mcpDir, schedulesDir, sharedDir, sharedEnvPath, soulPath, systemDbPath, toolsDir, triggersDir, workspaceDir } from '../config/paths.js'
import { logger } from '../lib/logger.js'
import { configuredExtraRoots } from '../tools/builtin/filesystem.js'
import { COWORKER_GID, COWORKER_UID, engineUid, imageCoworkerPresent } from './coworker-user.js'
import { removePreparedRecord, writePreparedRecord } from './prepared-record.js'

const execFileAsync = promisify(execFile)

const SECRET_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700
const TRAVERSE_ONLY_MODE = 0o711
const SHARED_ROOT_MODE = 0o2770
const SETFACL_BATCH = 200

type PermissionRun = { failures: number }

const newRun = (): PermissionRun => ({ failures: 0 })

function runWarning(run: PermissionRun | undefined, fields: Record<string, unknown>, message: string): void {
    if (run) run.failures++
    logger.warn(fields, message)
}

export const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'

const isRealDir = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isDirectory() ?? false

export const containsPath = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`)

export async function listDirOrEmpty(dir: string, run?: PermissionRun): Promise<string[]> {
    try {
        return await readdir(dir)
    } catch (err) {
        if (!isMissing(err)) runWarning(run, { dir, err: (err as Error).message }, 'data-dir migration: folder left unread')
        return []
    }
}

export async function chmodRegular(path: string, mode: number, kind: 'file' | 'dir', run?: PermissionRun): Promise<void> {
    try {
        const info = await lstat(path)
        if (kind === 'file' ? !info.isFile() : !info.isDirectory()) return
        await chmod(path, mode)
    } catch (err) {
        if (!isMissing(err)) runWarning(run, { path, err: (err as Error).message }, 'data-dir migration: mode left as is')
    }
}

async function listFolders(parent: string, run?: PermissionRun): Promise<string[]> {
    const folders: string[] = []
    for (const name of await listDirOrEmpty(parent, run)) {
        if (!isPathSegment(name)) continue
        if (await isRealDir(resolve(parent, name))) folders.push(name)
    }
    return folders
}

export const listAgentFolders = (run?: PermissionRun): Promise<string[]> => listFolders(agentsDir(), run)

export const listConnectionFolders = (run?: PermissionRun): Promise<string[]> => listFolders(connectionsDir(), run)

type DenyEntry = { path: string; mode: number; kind: 'file' | 'dir' }

const secretFile = (path: string): DenyEntry => ({ path, mode: SECRET_FILE_MODE, kind: 'file' })
const privateDir = (path: string): DenyEntry => ({ path, mode: PRIVATE_DIR_MODE, kind: 'dir' })

async function engineDenyList(run: PermissionRun): Promise<DenyEntry[]> {
    const tokens: string[] = []
    for (const name of await listDirOrEmpty(toolsDir(), run)) {
        const tool = resolve(toolsDir(), name)
        if (await isRealDir(tool)) tokens.push(resolve(tool, 'token'))
    }
    return [dbPath(), `${dbPath()}-wal`, `${dbPath()}-shm`, sharedEnvPath(), engineKeyPath(), ...tokens].map(secretFile)
}

async function connectionDenyList(run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [privateDir(connectionsDir()), ...(await listDirOrEmpty(connectionsDir(), run)).map(name => secretFile(resolve(connectionsDir(), name)))]
    for (const id of await listConnectionFolders(run)) {
        entries.push(privateDir(connectionDir(id)), secretFile(connectionConfigPath(id)), secretFile(connectionEnvPath(id)))
        if (await isRealDir(codexHomeDir(id))) entries.push(privateDir(codexHomeDir(id)), secretFile(codexAuthPath(id)))
        const homes = codexGenerationsDir(id)
        if (!(await isRealDir(homes))) continue
        entries.push(privateDir(homes))
        for (const name of await listDirOrEmpty(homes, run)) {
            const home = resolve(homes, name)
            if (await isRealDir(home)) entries.push(privateDir(home), secretFile(resolve(home, 'auth.json')))
        }
    }
    return entries
}

async function agentDenyList(id: string, run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [...[agentEnvPath(id), configPath(id), soulPath(id)].map(secretFile), ...[agentDataDir(id), triggersDir(id), schedulesDir(id), mcpDir(id)].map(privateDir)]
    if (await isRealDir(agentDataDir(id))) entries.push(secretFile(agentDataDbPath(id)), secretFile(systemDbPath(id)))
    if (await isRealDir(mcpDir(id))) {
        for (const name of await listDirOrEmpty(mcpDir(id), run)) {
            if (name.endsWith('.json')) entries.push(secretFile(resolve(mcpDir(id), name)))
        }
    }
    return entries
}

async function denyList(agents: string[], run: PermissionRun): Promise<DenyEntry[]> {
    const entries = [...(await engineDenyList(run)), ...(await connectionDenyList(run))]
    for (const id of agents) entries.push(...(await agentDenyList(id, run)))
    return entries
}

async function closeDenyList(entries: DenyEntry[], run: PermissionRun): Promise<void> {
    for (const { path, mode, kind } of entries) await chmodRegular(path, mode, kind, run)
}

async function setAcl(args: string[], paths: string[], scope: string, run: PermissionRun): Promise<void> {
    let failure: string | undefined
    for (let start = 0; start < paths.length; start += SETFACL_BATCH) {
        try {
            await execFileAsync('setfacl', ['-P', ...args, '--', ...paths.slice(start, start + SETFACL_BATCH)])
        } catch (err) {
            const { stderr, message } = err as { stderr?: string; message: string }
            failure ??= stderr?.trim() || message
        }
    }
    if (failure) runWarning(run, { path: scope, err: failure }, 'data-dir migration: access list left as is')
}

async function stripAccessLists(entries: DenyEntry[], run: PermissionRun): Promise<void> {
    const paths: string[] = []
    for (const { path } of entries) {
        const info = await lstat(path).catch(() => null)
        if (info?.isFile() || info?.isDirectory()) paths.push(path)
    }
    await setAcl(['-b'], paths, dataDir(), run)
}

async function listAclTargets(root: string, run: PermissionRun): Promise<{ dirs: string[]; files: string[]; hardlinks: number }> {
    const dirs = [root]
    const files: string[] = []
    let hardlinks = 0
    for (let index = 0; index < dirs.length; index++) {
        const dir = dirs[index]!
        for (const name of await listDirOrEmpty(dir, run)) {
            const path = resolve(dir, name)
            const info = await lstat(path).catch(() => null)
            if (info?.isDirectory()) dirs.push(path)
            else if (info?.isFile() && info.nlink === 1) files.push(path)
            else if (info?.isFile()) hardlinks++
        }
    }
    return { dirs, files, hardlinks }
}

async function openSharedRoot(root: string, uid: number, run: PermissionRun): Promise<void> {
    if (!(await isRealDir(root))) return
    try {
        await lchown(root, -1, COWORKER_GID)
    } catch (err) {
        runWarning(run, { path: root, err: (err as Error).message }, 'data-dir migration: group left as is')
    }
    await chmodRegular(root, SHARED_ROOT_MODE, 'dir', run)
    const { dirs, files, hardlinks } = await listAclTargets(root, run)
    if (hardlinks > 0) logger.warn({ path: root, hardlinks }, 'data-dir migration: files with several links left without access entries')
    await setAcl(['-m', `u:${uid}:rwX,u:${COWORKER_UID}:rwX,d:u:${uid}:rwX,d:u:${COWORKER_UID}:rwX`], dirs, root, run)
    await setAcl(['-m', `u:${uid}:rwX,u:${COWORKER_UID}:rwX`], files, root, run)
}

async function writeRecordOf(dataVersion: number): Promise<boolean> {
    try {
        await writePreparedRecord(dataVersion)
        return true
    } catch (err) {
        logger.warn({ err: (err as Error).message }, 'data-dir migration: sandbox-prepared record not written')
        return false
    }
}

export async function prepareDataDirPermissions(dataVersion: number): Promise<boolean> {
    await removePreparedRecord()
    const run = newRun()
    const uid = engineUid()
    const coworker = await imageCoworkerPresent()
    const agents = await listAgentFolders(run)
    const secrets = await denyList(agents, run)
    await closeDenyList(secrets, run)
    for (const dir of [dataDir(), agentsDir(), ...agents.map(id => agentDir(id))]) await chmodRegular(dir, TRAVERSE_ONLY_MODE, 'dir', run)
    if (coworker) {
        for (const root of [...agents.map(id => workspaceDir(id)), sharedDir(), ...configuredExtraRoots()]) await openSharedRoot(root, uid, run)
    } else {
        logger.warn('data-dir migration: sandbox user absent, shared roots left as they are')
    }
    await stripAccessLists(secrets, run)
    await closeDenyList(secrets, run)
    if (!coworker || run.failures > 0) return false
    return writeRecordOf(dataVersion)
}

async function sandboxRootRefusal(root: string, secrets: DenyEntry[]): Promise<string | null> {
    if (containsPath(root, resolve(dataDir()))) return 'it is the data dir or holds it'
    if (secrets.some(entry => containsPath(root, entry.path))) return 'it holds a data-dir secret'
    if (!(await isRealDir(root)) || (await realpath(root).catch(() => null)) !== root) return 'it is not a real directory'
    if (!(await imageCoworkerPresent())) return 'the sandbox user is absent'
    return null
}

async function prepareRoot(root: string): Promise<boolean> {
    const run = newRun()
    const secrets = await denyList(await listAgentFolders(run), run)
    const refusal = await sandboxRootRefusal(root, secrets)
    if (refusal) {
        logger.warn({ path: root, reason: refusal }, 'sandbox root: left as is')
        return false
    }
    await openSharedRoot(root, engineUid(), run)
    await stripAccessLists(secrets, run)
    await closeDenyList(secrets, run)
    return run.failures === 0
}

export async function prepareSandboxRoot(root: string): Promise<boolean> {
    try {
        return await prepareRoot(resolve(root))
    } catch (err) {
        logger.warn({ path: root, err: (err as Error).message }, 'sandbox root: left as is')
        return false
    }
}
