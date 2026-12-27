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
import { Textarea } from '@/components/ui/textarea'
import {
  DEFAULT_SECRET_HEADER_NAME,
  DEFAULT_SECRET_HEADER_SCHEME,
  type SecretMetadata
} from '../../../../../shared/secrets/secret-vault-contract'
import { parseAllowedHostsInput, saveSecret, updateSecretMetadata } from './secrets-client'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function SecretMetadataFields({
  idPrefix,
  hosts,
  description,
  headerName,
  headerScheme,
  onHostsChange,
  onDescriptionChange,
  onHeaderNameChange,
  onHeaderSchemeChange
}: {
  idPrefix: string
  hosts: string
  description: string
  headerName: string
  headerScheme: string
  onHostsChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onHeaderNameChange: (value: string) => void
  onHeaderSchemeChange: (value: string) => void
}): React.JSX.Element {
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-hosts`}>Allowed hosts</Label>
        <Input
          id={`${idPrefix}-hosts`}
          value={hosts}
          onChange={(event) => onHostsChange(event.target.value)}
          placeholder="api.github.com, *.example.com"
          className="font-mono"
          required
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-description`}>Description</Label>
        <Textarea
          id={`${idPrefix}-description`}
          value={description}
          onChange={(event) => onDescriptionChange(event.target.value)}
          placeholder="What this secret is used for"
          rows={2}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-header`}>Header name</Label>
          <Input
            id={`${idPrefix}-header`}
            value={headerName}
            onChange={(event) => onHeaderNameChange(event.target.value)}
            className="font-mono"
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-scheme`}>Header scheme</Label>
          <Input
            id={`${idPrefix}-scheme`}
            value={headerScheme}
            onChange={(event) => onHeaderSchemeChange(event.target.value)}
            placeholder="Bearer (or blank)"
            className="font-mono"
          />
        </div>
      </div>
    </>
  )
}

export function AddSecretDialog({
  open,
  onOpenChange,
  onSaved
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}): React.JSX.Element {
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [hosts, setHosts] = useState('')
  const [description, setDescription] = useState('')
  const [headerName, setHeaderName] = useState(DEFAULT_SECRET_HEADER_NAME)
  const [headerScheme, setHeaderScheme] = useState(DEFAULT_SECRET_HEADER_SCHEME)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reset = (): void => {
    setName('')
    setValue('')
    setHosts('')
    setDescription('')
    setHeaderName(DEFAULT_SECRET_HEADER_NAME)
    setHeaderScheme(DEFAULT_SECRET_HEADER_SCHEME)
    setError(null)
  }

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setError(null)
    const allowedHosts = parseAllowedHostsInput(hosts)
    if (allowedHosts.length === 0) {
      setError('Enter at least one allowed hostname (for example, api.github.com).')
      return
    }
    setSubmitting(true)
    try {
      await saveSecret({
        name: name.trim(),
        value,
        allowedHosts,
        description: description.trim(),
        headerName: headerName.trim() || DEFAULT_SECRET_HEADER_NAME,
        headerScheme: headerScheme.trim()
      })
      toast.success(`Saved secret "${name.trim()}".`)
      reset()
      onSaved()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          reset()
        }
        onOpenChange(next)
      }}
    >
      <DialogContent surface="security">
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Add secret</DialogTitle>
            <DialogDescription>
              Saved write-only in the encrypted daemon vault. The value can never be read back.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="secret-add-name">Name</Label>
              <Input
                id="secret-add-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="github-api-token"
                className="font-mono"
                autoComplete="off"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-add-value">Secret value</Label>
              <Input
                id="secret-add-value"
                type="password"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="Enter secret value"
                autoComplete="new-password"
                required
              />
            </div>
            <SecretMetadataFields
              idPrefix="secret-add"
              hosts={hosts}
              description={description}
              headerName={headerName}
              headerScheme={headerScheme}
              onHostsChange={setHosts}
              onDescriptionChange={setDescription}
              onHeaderNameChange={setHeaderName}
              onHeaderSchemeChange={setHeaderScheme}
            />
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
              Save secret
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function EditSecretMetadataDialog({
  secret,
  onClose,
  onSaved
}: {
  secret: SecretMetadata | null
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const [hosts, setHosts] = useState('')
  const [description, setDescription] = useState('')
  const [headerName, setHeaderName] = useState(DEFAULT_SECRET_HEADER_NAME)
  const [headerScheme, setHeaderScheme] = useState(DEFAULT_SECRET_HEADER_SCHEME)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (secret) {
      setHosts(secret.allowedHosts.join(', '))
      setDescription(secret.description)
      setHeaderName(secret.headerName)
      setHeaderScheme(secret.headerScheme)
      setError(null)
    }
  }, [secret])

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!secret) {
      return
    }
    setError(null)
    const allowedHosts = parseAllowedHostsInput(hosts)
    if (allowedHosts.length === 0) {
      setError('Enter at least one allowed hostname.')
      return
    }
    setSubmitting(true)
    try {
      await updateSecretMetadata({
        name: secret.name,
        allowedHosts,
        description: description.trim(),
        headerName: headerName.trim() || DEFAULT_SECRET_HEADER_NAME,
        headerScheme: headerScheme.trim()
      })
      toast.success(`Updated metadata for "${secret.name}".`)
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
            <DialogTitle>Edit secret metadata</DialogTitle>
            <DialogDescription>
              Update scope and header settings for{' '}
              <span className="font-mono text-foreground">{secret?.name}</span> without revealing
              the stored value.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <SecretMetadataFields
              idPrefix="secret-edit"
              hosts={hosts}
              description={description}
              headerName={headerName}
              headerScheme={headerScheme}
              onHostsChange={setHosts}
              onDescriptionChange={setDescription}
              onHeaderNameChange={setHeaderName}
              onHeaderSchemeChange={setHeaderScheme}
            />
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
