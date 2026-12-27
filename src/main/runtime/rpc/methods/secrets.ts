import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  DEFAULT_SECRET_HEADER_NAME,
  DEFAULT_SECRET_HEADER_SCHEME,
  secretOfferBody,
  type SecretOffer
} from '../../../../shared/secrets/secret-vault-contract'
import {
  SecretsFetchParams,
  SecretsListParams,
  SecretsOfferActionParams,
  SecretsOfferParams,
  SecretsRemoveParams,
  SecretsRotateParams,
  SecretsSetParams,
  SecretsUpdateMetadataParams
} from '../../../../shared/rpc-contract/secrets-params'
import { getSecretStore, hasSecretStore } from '../../../../shared/secure-storage/secret-store'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { orcadCredentialRoot } from '../../../orcad/credentials/orcad-plaintext-credential-migration'
import {
  createPreparedDaemonSecretVault,
  DaemonSecretVault
} from '../../../secrets/daemon-secret-vault'
import { fetchWithSecret } from '../../../secrets/secret-http-broker'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { defineMethod, InvalidArgumentError } from '../core'

const vaults = new WeakMap<OrcaRuntimeService, Promise<DaemonSecretVault>>()

function defaultVaultDir(): string {
  return join(orcadCredentialRoot(), 'secure-secrets')
}

export async function getRuntimeSecretVault(
  runtime: OrcaRuntimeService
): Promise<DaemonSecretVault> {
  let pending = vaults.get(runtime)
  if (!pending) {
    const vaultDir = defaultVaultDir()
    pending = hasSecretStore()
      ? Promise.resolve(
          new DaemonSecretVault({
            vaultDir,
            secretStore: getSecretStore()
          })
        )
      : createPreparedDaemonSecretVault({
          vaultDir,
          keyDir: orcadCredentialRoot()
        })
    vaults.set(runtime, pending)
    pending.catch(() => {
      if (vaults.get(runtime) === pending) {
        vaults.delete(runtime)
      }
    })
  }
  return pending
}

function mapVaultError(error: unknown): never {
  throw new InvalidArgumentError(error instanceof Error ? error.message : String(error))
}

export const SECRET_METHODS = [
  defineMethod({
    name: 'secrets.list',
    permission: 'workspace',
    params: SecretsListParams,
    handler: async (_params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      return { secrets: await vault.list() }
    }
  }),

  defineMethod({
    name: 'secrets.set',
    permission: 'accounts-admin',
    params: SecretsSetParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      try {
        const secret = await vault.set({
          name: params.name,
          value: params.value,
          allowedHosts: params.allowedHosts,
          description: params.description,
          headerName: params.headerName,
          headerScheme: params.headerScheme
        })
        if (params.offerId) {
          await vault.markOfferSaved(params.offerId)
        }
        return { secret }
      } catch (error) {
        mapVaultError(error)
      }
    }
  }),

  defineMethod({
    name: 'secrets.updateMetadata',
    permission: 'accounts-admin',
    params: SecretsUpdateMetadataParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      try {
        return {
          secret: await vault.updateMetadata({
            name: params.name,
            allowedHosts: params.allowedHosts,
            description: params.description,
            headerName: params.headerName,
            headerScheme: params.headerScheme
          })
        }
      } catch (error) {
        mapVaultError(error)
      }
    }
  }),

  defineMethod({
    name: 'secrets.rotate',
    permission: 'accounts-admin',
    params: SecretsRotateParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      try {
        return { secret: await vault.rotateValue(params.name, params.value) }
      } catch (error) {
        mapVaultError(error)
      }
    }
  }),

  defineMethod({
    name: 'secrets.remove',
    permission: 'accounts-admin',
    params: SecretsRemoveParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      try {
        return { removed: await vault.remove(params.name) }
      } catch (error) {
        mapVaultError(error)
      }
    }
  }),

  defineMethod({
    name: 'secrets.fetch',
    permission: 'workspace',
    params: SecretsFetchParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      try {
        return await fetchWithSecret(vault, {
          name: params.name,
          url: params.url,
          method: params.method,
          headers: params.headers,
          body: params.body
        })
      } catch (error) {
        mapVaultError(error)
      }
    }
  }),

  defineMethod({
    name: 'secrets.offer',
    permission: 'workspace',
    params: SecretsOfferParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      const offer: SecretOffer = {
        id: `secret-offer:${randomUUID()}`,
        name: params.name,
        description: (params.description ?? '').trim(),
        allowedHosts: params.allowedHosts,
        headerName: params.headerName ?? DEFAULT_SECRET_HEADER_NAME,
        headerScheme: params.headerScheme ?? DEFAULT_SECRET_HEADER_SCHEME,
        ...(params.callerSessionId ? { callerSessionId: params.callerSessionId } : {}),
        ...(params.callerLabel ? { callerLabel: params.callerLabel } : {}),
        createdAt: Date.now()
      }
      await vault.recordOffer(offer)
      let shown = false
      if (params.callerSessionId) {
        try {
          const host = getStructuredAgentSessionHost()
          const destination = await host?.captureAgentStartDestination(params.callerSessionId)
          if (host && destination) {
            shown =
              (await host.appendAgentStart(
                destination,
                {
                  body: secretOfferBody(offer),
                  messageId: offer.id
                },
                offer.createdAt
              )) !== false
          }
        } catch {
          shown = false
        }
      }
      return { offer, shown }
    }
  }),

  defineMethod({
    name: 'secrets.offerStatus',
    permission: 'workspace',
    params: SecretsOfferActionParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      return { status: await vault.getOfferStatus(params.offerId) }
    }
  }),

  defineMethod({
    name: 'secrets.offerDismiss',
    permission: 'accounts-admin',
    params: SecretsOfferActionParams,
    handler: async (params, { runtime }) => {
      const vault = await getRuntimeSecretVault(runtime)
      const record = await vault.dismissOffer(params.offerId)
      return { status: record?.status ?? null }
    }
  })
]
