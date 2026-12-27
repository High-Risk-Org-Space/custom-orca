import React, { useCallback, useEffect, useState } from 'react'
import { KeyRound, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { getIntlLocale } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import {
  formatSecretHeaderPreview,
  type SecretMetadata
} from '../../../../../shared/secrets/secret-vault-contract'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { AddSecretDialog, EditSecretMetadataDialog } from './SecretDialogs'
import { DeleteSecretDialog, RotateSecretDialog } from './SecretActionDialogs'
import { listSecrets } from './secrets-client'
import { SECRETS_SETTING_ANCHORS } from './secrets-search'

function formatTimestamp(timestamp: number | null, neverLabel: string): string {
  return timestamp === null ? neverLabel : new Date(timestamp).toLocaleString(getIntlLocale())
}

export function SecretsPane(): React.JSX.Element {
  const t = useTranslate()
  const [secrets, setSecrets] = useState<SecretMetadata[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [editing, setEditing] = useState<SecretMetadata | null>(null)
  const [rotating, setRotating] = useState<SecretMetadata | null>(null)
  const [deleting, setDeleting] = useState<SecretMetadata | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setSecrets(await listSecrets())
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const neverLabel = t('settings.secrets.meta.never', 'Never')

  return (
    <div id={SECRETS_SETTING_ANCHORS.vault} className="space-y-6">
      <SettingsGroup
        title={t('settings.secrets.group.title', 'Encrypted vault')}
        description={t(
          'settings.secrets.group.description',
          'Secrets are write-only and encrypted at rest with AES-256-GCM. Only the daemon injects them for matching HTTPS hosts.'
        )}
        action={
          <Button size="sm" onClick={() => setAddOpen(true)}>
            <Plus className="size-4" />
            {t('settings.secrets.actions.add', 'Add secret')}
          </Button>
        }
      >
        {loading ? (
          <div
            data-settings-row=""
            className="flex items-center gap-2 py-5 text-sm text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" />
            {t('settings.secrets.loading', 'Loading secrets...')}
          </div>
        ) : loadError ? (
          <div
            data-settings-row=""
            className="flex items-center justify-between gap-3 py-4 text-sm text-destructive"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{loadError}</span>
            <Button size="xs" variant="outline" onClick={() => void refresh()}>
              {t('settings.secrets.actions.retry', 'Retry')}
            </Button>
          </div>
        ) : secrets.length === 0 ? (
          <div
            data-settings-row=""
            className="flex flex-col items-start gap-2 py-6 text-sm text-muted-foreground"
          >
            <p>{t('settings.secrets.empty', 'No secrets stored yet.')}</p>
            <Button size="xs" variant="secondary" onClick={() => setAddOpen(true)}>
              {t('settings.secrets.actions.addFirst', 'Add your first secret')}
            </Button>
          </div>
        ) : (
          secrets.map((secret) => {
            const allowedDomains = secret.allowedHosts
            return (
              <div key={secret.name} data-settings-row="" className="flex flex-col gap-3 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="font-mono text-sm font-medium text-foreground">
                        {secret.name}
                      </span>
                      <Badge variant="outline">
                        <span className="font-mono">
                          {formatSecretHeaderPreview(secret.headerName, secret.headerScheme)}
                        </span>
                      </Badge>
                    </div>
                    {secret.description ? (
                      <p className="text-settings-detail text-muted-foreground [overflow-wrap:anywhere]">
                        {secret.description}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button size="xs" variant="outline" onClick={() => setEditing(secret)}>
                      <Pencil className="size-3.5" />
                      {t('settings.secrets.actions.edit', 'Edit')}
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => setRotating(secret)}>
                      <RefreshCw className="size-3.5" />
                      {t('settings.secrets.actions.rotate', 'Rotate')}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      onClick={() => setDeleting(secret)}
                    >
                      <Trash2 className="size-3.5" />
                      {t('settings.secrets.actions.delete', 'Delete')}
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('settings.secrets.fields.allowedHosts', 'Allowed hosts')}
                  </span>
                  {allowedDomains.map((domain) => (
                    <Badge key={domain} variant="secondary">
                      <span className="font-mono">{domain}</span>
                    </Badge>
                  ))}
                </div>

                <div className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
                  <span>
                    {t('settings.secrets.meta.created', 'Created {{date}}', {
                      date: formatTimestamp(secret.createdAt, neverLabel)
                    })}
                  </span>
                  <span>
                    {t('settings.secrets.meta.lastUsed', 'Last used {{date}}', {
                      date: formatTimestamp(secret.lastUsedAt, neverLabel)
                    })}
                  </span>
                  <span>
                    {t('settings.secrets.meta.uses', 'Uses {{count}}', { count: secret.useCount })}
                  </span>
                </div>
              </div>
            )
          })
        )}
      </SettingsGroup>

      <AddSecretDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        onSaved={() => {
          setAddOpen(false)
          void refresh()
        }}
      />
      <EditSecretMetadataDialog
        secret={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null)
          void refresh()
        }}
      />
      <RotateSecretDialog
        secret={rotating}
        onClose={() => setRotating(null)}
        onSaved={() => {
          setRotating(null)
          void refresh()
        }}
      />
      <DeleteSecretDialog
        secret={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={() => {
          setDeleting(null)
          void refresh()
        }}
      />
    </div>
  )
}
