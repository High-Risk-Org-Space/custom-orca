import React, { useEffect, useState } from 'react'
import { Check, KeyRound, Loader2, ShieldAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SecuritySurface } from '@/components/ui/security-surface'
import { useTranslate } from '@/i18n/use-translate'
import {
  formatSecretHeaderPreview,
  type SecretOffer,
  type SecretOfferStatus
} from '../../../../shared/secrets/secret-vault-contract'
import {
  dismissSecretOffer,
  readSecretOfferStatus,
  saveSecret
} from '../settings/secrets/secrets-client'
import {
  NativeChatCardActions,
  NativeChatCardAvatar,
  NativeChatCardFrame,
  NativeChatCardStatus
} from './NativeChatCardFrame'

export function NativeChatSecretOfferCard({ offer }: { offer: SecretOffer }): React.JSX.Element {
  const t = useTranslate()
  const [status, setStatus] = useState<SecretOfferStatus>('pending')
  const [value, setValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void readSecretOfferStatus(offer.id)
      .then((current) => {
        if (active && current) {
          setStatus(current)
        }
      })
      .catch(() => {
        // Leave pending state if status lookup fails temporarily.
      })
    return () => {
      active = false
    }
  }, [offer.id])

  const handleSave = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!value) {
      setError(
        t('components.native-chat.secretOffer.valueRequired', 'Enter the secret value to save.')
      )
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      await saveSecret({
        name: offer.name,
        value,
        allowedHosts: offer.allowedHosts,
        description: offer.description,
        headerName: offer.headerName,
        headerScheme: offer.headerScheme,
        offerId: offer.id
      })
      setValue('')
      setStatus('saved')
      toast.success(
        t(
          'components.native-chat.secretOffer.savedToast',
          'Saved secret "{{name}}" to the encrypted vault.',
          { name: offer.name }
        )
      )
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDismiss = async (): Promise<void> => {
    setError(null)
    setSubmitting(true)
    try {
      await dismissSecretOffer(offer.id)
      setValue('')
      setStatus('dismissed')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSubmitting(false)
    }
  }

  const headerPreview = formatSecretHeaderPreview(offer.headerName, offer.headerScheme)
  const caller =
    offer.callerLabel ??
    offer.callerSessionId ??
    t('components.native-chat.secretOffer.thisSession', 'This session')
  const allowedDomains = offer.allowedHosts

  const statusBadge =
    status === 'saved' ? (
      <NativeChatCardStatus tone="success">
        {t('components.native-chat.secretOffer.statusSaved', 'Saved')}
      </NativeChatCardStatus>
    ) : status === 'dismissed' ? (
      <NativeChatCardStatus tone="muted">
        {t('components.native-chat.secretOffer.statusDismissed', 'Dismissed')}
      </NativeChatCardStatus>
    ) : (
      <NativeChatCardStatus tone="warning">
        {t('components.native-chat.secretOffer.statusPending', 'Approval needed')}
      </NativeChatCardStatus>
    )

  return (
    <SecuritySurface>
      <div>
        <NativeChatCardFrame
          avatar={
            <NativeChatCardAvatar>
              {status === 'saved' ? (
                <Check className="size-4 text-status-success" />
              ) : (
                <KeyRound className="size-4 text-muted-foreground" />
              )}
            </NativeChatCardAvatar>
          }
          heading={t(
            'components.native-chat.secretOffer.heading',
            'Secret request from {{caller}}',
            {
              caller
            }
          )}
          status={statusBadge}
          title={<span className="font-mono">{offer.name}</span>}
          footer={
            status === 'pending' ? (
              <NativeChatCardActions
                start={
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={submitting}
                    onClick={() => void handleDismiss()}
                  >
                    {t('components.native-chat.secretOffer.dismiss', 'Dismiss')}
                  </Button>
                }
              >
                <Button
                  type="submit"
                  form={`secret-offer-form-${offer.id}`}
                  size="xs"
                  disabled={submitting || value.length === 0}
                >
                  {submitting ? <Loader2 className="size-3.5 animate-spin" /> : null}
                  {t('components.native-chat.secretOffer.save', 'Save to vault')}
                </Button>
              </NativeChatCardActions>
            ) : undefined
          }
        >
          <div className="mt-2 space-y-2.5 text-xs">
            {offer.description ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">{offer.description}</p>
            ) : null}

            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                <ShieldAlert className="size-3.5 shrink-0" />
                {t('components.native-chat.secretOffer.allowedHosts', 'Allowed API hosts')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {allowedDomains.map((domain) => (
                  <Badge key={domain} variant="secondary">
                    <span className="font-mono">{domain}</span>
                  </Badge>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('components.native-chat.secretOffer.headerInjection', 'Header injection')}
              </div>
              <code className="block rounded-md border border-border bg-muted px-2 py-1 font-mono text-2xs text-foreground [overflow-wrap:anywhere]">
                {headerPreview}
              </code>
            </div>

            {status === 'pending' ? (
              <form
                id={`secret-offer-form-${offer.id}`}
                onSubmit={(event) => void handleSave(event)}
                className="space-y-1.5 pt-1"
              >
                <Label htmlFor={`secret-offer-input-${offer.id}`} variant="dialog-field">
                  {t(
                    'components.native-chat.secretOffer.inputLabel',
                    'Secret value (write-only, never posted to chat)'
                  )}
                </Label>
                <Input
                  id={`secret-offer-input-${offer.id}`}
                  type="password"
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder={t(
                    'components.native-chat.secretOffer.inputPlaceholder',
                    'Paste secret value'
                  )}
                  autoComplete="new-password"
                  disabled={submitting}
                />
                {error ? <p className="text-xs text-destructive">{error}</p> : null}
              </form>
            ) : status === 'saved' ? (
              <p className="text-muted-foreground">
                {t(
                  'components.native-chat.secretOffer.savedNote',
                  'Saved directly into the encrypted vault. The value was never added to this transcript.'
                )}
              </p>
            ) : (
              <p className="text-muted-foreground">
                {t(
                  'components.native-chat.secretOffer.dismissedNote',
                  'Request dismissed. No secret was saved.'
                )}
              </p>
            )}
          </div>
        </NativeChatCardFrame>
      </div>
    </SecuritySurface>
  )
}
