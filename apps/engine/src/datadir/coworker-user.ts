export const COWORKER_UID = 10002
export const COWORKER_GID = 10002

export function engineUid(): number {
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error('data-dir permissions need a platform with user ids')
    if (uid === COWORKER_UID) throw new Error(`the engine must not run as the coworker user (uid ${COWORKER_UID})`)
    return uid
}
