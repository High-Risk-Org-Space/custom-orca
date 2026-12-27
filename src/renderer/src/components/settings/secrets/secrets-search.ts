import { translate } from '@/i18n/i18n'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { translateSearchKeyword } from '../search/settings-search-keywords'

export const SECRETS_SETTING_ANCHORS = {
  vault: 'secrets-vault'
} as const

export const getSecretsPaneSearchEntries = createLocalizedCatalog(() => [
  {
    targetSectionId: SECRETS_SETTING_ANCHORS.vault,
    title: translate('settings.secrets.search.title', 'Secrets'),
    description: translate(
      'settings.secrets.search.description',
      'Write-only encrypted API secrets scoped to allowed hostnames.'
    ),
    keywords: [
      ...translateSearchKeyword('settings.secrets.search.kwSecrets', 'secrets'),
      ...translateSearchKeyword('settings.secrets.search.kwVault', 'vault'),
      ...translateSearchKeyword('settings.secrets.search.kwApiKey', 'api key'),
      ...translateSearchKeyword('settings.secrets.search.kwToken', 'token'),
      ...translateSearchKeyword('settings.secrets.search.kwCredentials', 'credentials')
    ]
  }
])
