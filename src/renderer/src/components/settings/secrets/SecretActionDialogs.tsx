import React, { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useTranslate } from '@/i18n/use-translate'
import type { SecretMetadata } from '../../../../../shared/secrets/secret-vault-contract'
import { removeSecret, rotateSecretValue } from './secrets-client'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function RotateSecretForm({
  secret,
  onClose,
  onSaved
}: {
  secret: SecretMetadata
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const [value, setValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      await rotateSecretValue(secret.name, value)
      setValue('')
      toast.success(
        t('settings.secrets.toast.rotated', 'Rotated value for "{{name}}".', { name: secret.name })
      )
      onSaved()
    } catch (failure) {
      setError(errorMessage(failure))
    }
    setSubmitting(false)
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('settings.secrets.rotate.title', 'Rotate secret value')}</DialogTitle>
        <DialogDescription>
          {t(
            'settings.secrets.rotate.description',
            'Replace the encrypted value for {{name}}. Existing allowed hosts and header settings stay unchanged.',
            { name: secret.name }
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="secret-rotate-value">
          {t('settings.secrets.rotate.fieldLabel', 'New secret value')}
        </Label>
        <Input
          id="secret-rotate-value"
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t('settings.secrets.rotate.placeholder', 'Enter new secret value')}
          autoComplete="new-password"
          required
        />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t('settings.secrets.actions.cancel', 'Cancel')}
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
          {t('settings.secrets.rotate.submit', 'Rotate value')}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function RotateSecretDialog({
  secret,
  onClose,
  onSaved
}: {
  secret: SecretMetadata | null
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  return (
    <Dialog open={secret !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent surface="security">
        {secret ? (
          <RotateSecretForm
            key={`${secret.name}:${secret.updatedAt}`}
            secret={secret}
            onClose={onClose}
            onSaved={onSaved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

export function DeleteSecretDialog({
  secret,
  onClose,
  onDeleted
}: {
  secret: SecretMetadata | null
  onClose: () => void
  onDeleted: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleConfirm = async (): Promise<void> => {
    if (!secret) {
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      await removeSecret(secret.name)
      toast.success(
        t('settings.secrets.toast.deleted', 'Deleted secret "{{name}}".', { name: secret.name })
      )
      onDeleted()
    } catch (failure) {
      setError(errorMessage(failure))
    }
    setSubmitting(false)
  }

  const handleOpenChange = (next: boolean): void => {
    if (!next) {
      setError(null)
      onClose()
    }
  }

  return (
    <Dialog open={secret !== null} onOpenChange={handleOpenChange}>
      <DialogContent surface="security">
        <DialogHeader>
          <DialogTitle>{t('settings.secrets.delete.title', 'Delete secret')}</DialogTitle>
          <DialogDescription>
            {t(
              'settings.secrets.delete.description',
              'Remove {{name}} and its encrypted ciphertext from the vault. This cannot be undone.',
              { name: secret?.name ?? '' }
            )}
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
            {t('settings.secrets.actions.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
            {t('settings.secrets.delete.submit', 'Delete secret')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
