import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type {
  SecretMetadata,
  SecretOfferStatus
} from '../../../../../shared/secrets/secret-vault-contract'

const LOCAL_TARGET = { kind: 'local' as const, hostId: LOCAL_EXECUTION_HOST_ID }

export type SaveSecretInput = {
  name: string
  value: string
  allowedHosts: string[]
  description?: string
  headerName?: string
  headerScheme?: string
  offerId?: string
}

export type UpdateSecretMetadataInput = {
  name: string
  allowedHosts?: string[]
  description?: string
  headerName?: string
  headerScheme?: string
}

export async function listSecrets(): Promise<SecretMetadata[]> {
  const result = await callRuntimeRpc<{ secrets: SecretMetadata[] }>(
    LOCAL_TARGET,
    'secrets.list',
    {}
  )
  return result.secrets
}

export async function saveSecret(input: SaveSecretInput): Promise<SecretMetadata> {
  const result = await callRuntimeRpc<{ secret: SecretMetadata }>(
    LOCAL_TARGET,
    'secrets.set',
    input
  )
  return result.secret
}

export async function updateSecretMetadata(
  input: UpdateSecretMetadataInput
): Promise<SecretMetadata> {
  const result = await callRuntimeRpc<{ secret: SecretMetadata }>(
    LOCAL_TARGET,
    'secrets.updateMetadata',
    input
  )
  return result.secret
}

export async function rotateSecretValue(name: string, value: string): Promise<SecretMetadata> {
  const result = await callRuntimeRpc<{ secret: SecretMetadata }>(LOCAL_TARGET, 'secrets.rotate', {
    name,
    value
  })
  return result.secret
}

export async function removeSecret(name: string): Promise<boolean> {
  const result = await callRuntimeRpc<{ removed: boolean }>(LOCAL_TARGET, 'secrets.remove', {
    name
  })
  return result.removed
}

export async function readSecretOfferStatus(offerId: string): Promise<SecretOfferStatus | null> {
  const result = await callRuntimeRpc<{ status: SecretOfferStatus | null }>(
    LOCAL_TARGET,
    'secrets.offerStatus',
    { offerId }
  )
  return result.status
}

export async function dismissSecretOffer(offerId: string): Promise<SecretOfferStatus | null> {
  const result = await callRuntimeRpc<{ status: SecretOfferStatus | null }>(
    LOCAL_TARGET,
    'secrets.offerDismiss',
    { offerId }
  )
  return result.status
}

export function parseAllowedHostsInput(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}
