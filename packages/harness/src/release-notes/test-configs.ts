/* The configurations the release notes tests share: auth's fixed group and harness's independent packages. */
import { parseReleaseNotesConfig } from './config.js';

export const AUTH = parseReleaseNotesConfig({
  repo: 'noctcore/auth',
  site: 'https://noctcore.github.io/auth',
  shape: 'fixed',
  packages: [
    '@noctcore/auth',
    '@noctcore/auth-nestjs',
    '@noctcore/auth-prisma',
    '@noctcore/auth-redis',
    '@noctcore/auth-trpc',
  ],
  label: '`@noctcore/auth*`',
  preOneWarning:
    'Early 0.x releases are not meant for production apps yet. The API may have breaking changes before 1.0.',
});

export const HARNESS = parseReleaseNotesConfig({
  repo: 'noctcore/harness',
  site: 'https://noctcore.github.io/harness',
  shape: 'independent',
  packages: ['@noctcore/harness', '@noctcore/harness-mutation'],
});
