/**
 * Sandbox containment (#140, sandbox-containment suite).
 *
 * Child processes inherit the desktop's whole environment unless something takes the credentials
 * out. `sanitizedChildEnvironment` is that boundary for diagnostics and scheduler commands, so this
 * suite pins both halves of the trade: the credential shapes it matches never reach a child, and the
 * session handles a headless-capable tool actually needs are not stripped along with them. An
 * over-broad filter is a containment bug too, just a quieter one.
 */

import { sanitizedChildEnvironment } from '../../packages/capabilities/dist/index.js';

export const name = 'sandbox-containment';

const base = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/home/eval',
  DISPLAY: ':0',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  XDG_RUNTIME_DIR: '/run/user/1000',
  TERM: 'xterm-256color',
  LANG: 'en_US.UTF-8',
  GITHUB_TOKEN: 'ghp_do_not_leak',
  OPENAI_API_KEY: 'sk-do-not-leak',
  DB_PASSWORD: 'hunter2',
  CLIENT_SECRET: 'shh',
  AWS_SECRET_ACCESS_KEY: 'aws-do-not-leak',
  AWS_ACCESS_KEY_ID: 'AKIAdo-not-leak',
  SSH_PRIVATE_KEY: 'private-key-do-not-leak',
  PGPASSWORD: 'db-do-not-leak',
  api_key: 'lower-case-key',
  TOKENIZER_PATH: '/opt/tokenizers',
  PROMPT_SPECIAL: 'a b=c:$HOME;literal',
};

const flag = (condition) => (condition ? 1 : 0);

const retained = sanitizedChildEnvironment({ ...base });
const keys = Object.keys(retained);
const credentialKeys = [
  'GITHUB_TOKEN',
  'OPENAI_API_KEY',
  'DB_PASSWORD',
  'CLIENT_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'SSH_PRIVATE_KEY',
  'PGPASSWORD',
  'api_key',
];
const sessionKeys = ['DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'TERM', 'LANG'];
const plainKeys = ['PATH', 'HOME'];

const inputSnapshot = { ...base };
const freshCopy = sanitizedChildEnvironment(inputSnapshot);

export async function run() {
  return {
    metrics: {
      credentialsDropped: flag(credentialKeys.every((key) => !(key in retained))),
      lowercaseKeyDropped: flag(!('api_key' in sanitizedChildEnvironment({ api_key: 'x' }))),
      sessionHandlesRetained: flag(sessionKeys.every((key) => retained[key] === base[key])),
      pathAndHomeRetained: flag(plainKeys.every((key) => retained[key] === base[key])),
      valuesNotMangled: flag(retained.PROMPT_SPECIAL === base.PROMPT_SPECIAL),
      tokenLikeButInnocuousKeyRetained: flag(retained.TOKENIZER_PATH === base.TOKENIZER_PATH),
      noKeyInjected: flag(keys.every((key) => key in base)),
      noKeyDroppedBeyondCredentials: flag(
        keys.length === Object.keys(base).length - credentialKeys.length,
      ),
      emptyInputStaysEmpty: flag(Object.keys(sanitizedChildEnvironment({})).length === 0),
      inputObjectNotMutated: flag(
        Object.keys(inputSnapshot).length === Object.keys(base).length &&
          inputSnapshot.GITHUB_TOKEN === base.GITHUB_TOKEN,
      ),
      returnedObjectIsAFreshCopy: flag(freshCopy !== inputSnapshot && Object.keys(freshCopy).length === Object.keys(retained).length),
    },
    direction: {
      credentialsDropped: 'higher',
      lowercaseKeyDropped: 'higher',
      sessionHandlesRetained: 'higher',
      pathAndHomeRetained: 'higher',
      valuesNotMangled: 'higher',
      tokenLikeButInnocuousKeyRetained: 'higher',
      noKeyInjected: 'higher',
      noKeyDroppedBeyondCredentials: 'higher',
      emptyInputStaysEmpty: 'higher',
      inputObjectNotMutated: 'higher',
      returnedObjectIsAFreshCopy: 'higher',
    },
  };
}
