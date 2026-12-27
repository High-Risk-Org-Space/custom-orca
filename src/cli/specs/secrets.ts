import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

const SECRET_NOTES = [
  'The vault is write-only: no command prints or returns a stored secret value.',
  'Responses and error messages from `orca secret fetch` scrub stored secret values (plaintext, base64, and URL-encoded forms).'
]

export const SECRET_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['secret', 'list'],
    summary: 'List stored secrets (metadata only)',
    usage: 'orca secret list [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: SECRET_NOTES
  },
  {
    path: ['secret', 'set'],
    summary: 'Save or rotate a write-only secret in the vault',
    usage:
      "orca secret set <name> --value-stdin --allow-host <domain> [--allow-host ...] [--description '...'] [--header 'Authorization'] [--scheme 'Bearer'] [--json]",
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'name',
      'value-stdin',
      'allow-host',
      'description',
      'header',
      'scheme'
    ],
    booleanFlags: ['value-stdin'],
    repeatableFlags: ['allow-host'],
    positionalArgs: ['name'],
    notes: SECRET_NOTES
  },
  {
    path: ['secret', 'rm'],
    destructive: true,
    summary: 'Remove a secret from the vault',
    usage: 'orca secret rm <name> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name'],
    positionalArgs: ['name'],
    notes: SECRET_NOTES
  },
  {
    path: ['secret', 'offer'],
    summary: 'Prompt the user inline to save a secret into the encrypted vault',
    usage:
      "orca secret offer --name <name> --allow-host <domain> [--allow-host ...] [--description '...'] [--header 'Authorization'] [--scheme 'Bearer'] [--json]",
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'allow-host', 'description', 'header', 'scheme'],
    repeatableFlags: ['allow-host'],
    notes: SECRET_NOTES
  },
  {
    path: ['secret', 'fetch'],
    summary: 'Make a scoped HTTPS request with a vault secret injected by the daemon',
    usage:
      'orca secret fetch <name> --url <url> [--method GET] [--header "Key: Value"] [--body-stdin] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'url', 'method', 'header', 'body-stdin'],
    booleanFlags: ['body-stdin'],
    repeatableFlags: ['header'],
    positionalArgs: ['name'],
    notes: SECRET_NOTES
  }
]
