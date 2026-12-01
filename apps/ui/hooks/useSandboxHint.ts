import type { SandboxReason } from '@moldwright/contracts'
import { useTranslations } from 'next-intl'
import { useCallback } from 'react'

export function useSandboxHint(): (code: SandboxReason | null) => string {
    const t = useTranslations('dialogs.engineSandbox.hints')
    return useCallback((code: SandboxReason | null) => (code && t.has(code) ? t(code) : t('fallback')), [t])
}
