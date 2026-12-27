import React, { useCallback, useEffect, useState } from 'react'
import { KeyRound, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  formatSecretHeaderPreview,
  type SecretMetadata
} from '../../../../../shared/secrets/secret-vault-contract'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { AddSecretDialog, EditSecretMetadataDialog } from './SecretDialogs'
import { DeleteSecretDialog, RotateSecretDialog } from './SecretActionDialogs'
import { listSecrets } from './secrets-client'
import { SECRETS_SETTING_ANCHORS } from './secrets-search'

function formatDate(timestamp: number | null): string {
  return timestamp === null ? 'Never' : new Date(timestamp).toLocaleString()
}

export function SecretsPane(): React.JSX.Element {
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

  return (
    <div id={SECRETS_SETTING_ANCHORS.vault} className="space-y-6">
      <SettingsGroup
        title="Encrypted vault"
        description="Secrets are write-only and encrypted at rest with AES-256-GCM. Only the daemon injects them for matching HTTPS hosts."
        action={
          <Button size="sm" onClick={() => setAddOpen(true)}>
            <Plus className="size-4" />
            Add secret
          </Button>
        }
      >
        {loading ? (
          <div
            data-settings-row=""
            className="flex items-center gap-2 py-5 text-sm text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" />
            Loading secrets...
          </div>
        ) : loadError ? (
          <div
            data-settings-row=""
            className="flex items-center justify-between gap-3 py-4 text-sm text-destructive"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{loadError}</span>
            <Button size="xs" variant="outline" onClick={() => void refresh()}>
              Retry
            </Button>
          </div>
        ) : secrets.length === 0 ? (
          <div
            data-settings-row=""
            className="flex flex-col items-start gap-2 py-6 text-sm text-muted-foreground"
          >
            <p>No secrets stored yet.</p>
            <Button size="xs" variant="secondary" onClick={() => setAddOpen(true)}>
              Add your first secret
            </Button>
          </div>
        ) : (
          secrets.map((secret) => (
            <div key={secret.name} data-settings-row="" className="flex flex-col gap-3 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-mono text-sm font-medium text-foreground">
                      {secret.name}
                    </span>
                    <Badge variant="outline" className="font-mono text-2xs">
                      {formatSecretHeaderPreview(secret.headerName, secret.headerScheme)}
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
                    Edit
                  </Button>
                  <Button size="xs" variant="outline" onClick={() => setRotating(secret)}>
                    <RefreshCw className="size-3.5" />
                    Rotate
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setDeleting(secret)}
                  >
                    <Trash2 className="size-3.5" />
                    Delete
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Allowed hosts
                </span>
                {secret.allowedHosts.map((host) => (
                  <Badge key={host} variant="secondary" className="font-mono text-2xs">
                    {host}
                  </Badge>
                ))}
              </div>

              <div className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
                <span>Created {formatDate(secret.createdAt)}</span>
                <span>Last used {formatDate(secret.lastUsedAt)}</span>
                <span>Uses {secret.useCount}</span>
              </div>
            </div>
          ))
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
