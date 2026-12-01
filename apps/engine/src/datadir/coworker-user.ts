import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const COWORKER_UID = 10002
export const COWORKER_GID = 10002
const COWORKER_NAME = 'coworker'

const execFileAsync = promisify(execFile)

export function engineUid(): number {
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error('data-dir permissions need a platform with user ids')
    if (uid === COWORKER_UID) throw new Error(`the engine must not run as the coworker user (uid ${COWORKER_UID})`)
    return uid
}

async function isImageAccount(database: 'passwd' | 'group', id: number): Promise<boolean> {
    const { stdout } = await execFileAsync('getent', [database, String(id)])
    const lines = stdout.trim().split('\n')
    if (lines.length !== 1) return false
    const [name, , numericId] = lines[0]!.split(':')
    return name === COWORKER_NAME && numericId === String(id)
}

export async function imageCoworkerPresent(): Promise<boolean> {
    try {
        return (await isImageAccount('passwd', COWORKER_UID)) && (await isImageAccount('group', COWORKER_GID))
    } catch {
        return false
    }
}
