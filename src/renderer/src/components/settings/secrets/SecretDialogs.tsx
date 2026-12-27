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
import { Textarea } from '@/components/ui/textarea'
import { useTranslate } from '@/i18n/use-translate'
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
  const t = useTranslate()
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-hosts`}>
          {t('settings.secrets.fields.allowedHosts', 'Allowed hosts')}
        </Label>
        <Input
          id={`${idPrefix}-hosts`}
          variant="code"
          value={hosts}
          onChange={(event) => onHostsChange(event.target.value)}
          placeholder={t(
            'settings.secrets.fields.allowedHostsPlaceholder',
            'api.github.com, *.example.com'
          )}
          required
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-description`}>
          {t('settings.secrets.fields.description', 'Description')}
        </Label>
        <Textarea
          id={`${idPrefix}-description`}
          value={description}
          onChange={(event) => onDescriptionChange(event.target.value)}
          placeholder={t(
            'settings.secrets.fields.descriptionPlaceholder',
            'What this secret is used for'
          )}
          rows={2}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-header`}>
            {t('settings.secrets.fields.headerName', 'Header name')}
          </Label>
          <Input
            id={`${idPrefix}-header`}
            variant="code"
            value={headerName}
            onChange={(event) => onHeaderNameChange(event.target.value)}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-scheme`}>
            {t('settings.secrets.fields.headerScheme', 'Header scheme')}
          </Label>
          <Input
            id={`${idPrefix}-scheme`}
            variant="code"
            value={headerScheme}
            onChange={(event) => onHeaderSchemeChange(event.target.value)}
            placeholder={t('settings.secrets.fields.headerSchemePlaceholder', 'Bearer (or blank)')}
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
  const t = useTranslate()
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
      setError(
        t(
          'settings.secrets.errors.hostRequired',
          'Enter at least one allowed hostname (for example, api.github.com).'
        )
      )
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
      toast.success(
        t('settings.secrets.toast.saved', 'Saved secret "{{name}}".', { name: name.trim() })
      )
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
            <DialogTitle>{t('settings.secrets.add.title', 'Add secret')}</DialogTitle>
            <DialogDescription>
              {t(
                'settings.secrets.add.description',
                'Saved write-only in the encrypted daemon vault. The value can never be read back.'
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="secret-add-name">{t('settings.secrets.fields.name', 'Name')}</Label>
              <Input
                id="secret-add-name"
                variant="code"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('settings.secrets.fields.namePlaceholder', 'github-api-token')}
                autoComplete="off"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-add-value">
                {t('settings.secrets.fields.value', 'Secret value')}
              </Label>
              <Input
                id="secret-add-value"
                type="password"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder={t('settings.secrets.fields.valuePlaceholder', 'Enter secret value')}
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
              {t('settings.secrets.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
              {t('settings.secrets.add.submit', 'Save secret')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function EditSecretMetadataForm({
  secret,
  onClose,
  onSaved
}: {
  secret: SecretMetadata
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const [hosts, setHosts] = useState(secret.allowedHosts.join(', '))
  const [description, setDescription] = useState(secret.description)
  const [headerName, setHeaderName] = useState(secret.headerName)
  const [headerScheme, setHeaderScheme] = useState(secret.headerScheme)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setError(null)
    const allowedHosts = parseAllowedHostsInput(hosts)
    if (allowedHosts.length === 0) {
      setError(
        t('settings.secrets.errors.hostRequiredShort', 'Enter at least one allowed hostname.')
      )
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
      toast.success(
        t('settings.secrets.toast.updated', 'Updated metadata for "{{name}}".', {
          name: secret.name
        })
      )
      onSaved()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('settings.secrets.edit.title', 'Edit secret metadata')}</DialogTitle>
        <DialogDescription>
          {t(
            'settings.secrets.edit.description',
            'Update scope and header settings for {{name}} without revealing the stored value.',
            { name: secret.name }
          )}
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
          {t('settings.secrets.actions.cancel', 'Cancel')}
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
          {t('settings.secrets.edit.submit', 'Save changes')}
        </Button>
      </DialogFooter>
    </form>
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
  return (
    <Dialog open={secret !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent surface="security">
        {secret ? (
          <EditSecretMetadataForm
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
