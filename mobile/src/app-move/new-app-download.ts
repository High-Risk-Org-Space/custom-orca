import { Linking } from 'react-native'

export const NEW_APP_PLAY_URL = 'https://github.com/High-Risk-Org-Space/custom-orca/releases'
const RELEASES_PAGE_URL = 'https://github.com/High-Risk-Org-Space/custom-orca/releases'

export async function openNewAppDownload(): Promise<void> {
  await Linking.openURL(RELEASES_PAGE_URL).catch(() => {})
}
