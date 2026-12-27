import React, { useEffect, useState } from 'react'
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
import type { SecretMetadata } from '../../../../../shared/secrets/secret-vault-contract'
import { removeSecret, rotateSecretValue } from './secrets-client'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  const [value, setValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (secret) {
      setValue('')
      setError(null)
    }
  }, [secret])

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!secret) {
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      await rotateSecretValue(secret.name, value)
      setValue('')
      toast.success(`Rotated value for "${secret.name}".`)
      onSaved()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={secret !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent surface="security">
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Rotate secret value</DialogTitle>
            <DialogDescription>
              Replace the encrypted value for{' '}
              <span className="font-mono text-foreground">{secret?.name}</span>. Existing allowed
              hosts and header settings stay unchanged.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="secret-rotate-value">New secret value</Label>
            <Input
              id="secret-rotate-value"
              type="password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder="Enter new secret value"
              autoComplete="new-password"
              required
            />
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
              Rotate value
            </Button>
          </DialogFooter>
        </form>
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
      toast.success(`Deleted secret "${secret.name}".`)
      onDeleted()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={secret !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent surface="security">
        <DialogHeader>
          <DialogTitle>Delete secret</DialogTitle>
          <DialogDescription>
            Remove <span className="font-mono text-foreground">{secret?.name}</span> and its
            encrypted ciphertext from the vault. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
            Delete secret
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
