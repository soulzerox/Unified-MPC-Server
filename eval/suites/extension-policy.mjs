/**
 * Extension settings and enablement policy (#140, extension-policy suite).
 *
 * `parseExtensionsSettings` / `isServerEnabled` / `isSkillRootEnabled` decide whether an MCP server or
 * a Skill root is allowed to load at all, and they are pure: a settings blob in, a boolean out. That
 * makes them the cheapest place to pin the invariant that matters — a disabled server never becomes
 * reachable because of how the allowlist, the case of its name or the shape of the settings JSON is
 * written. A malformed blob must not turn into a wider surface either.
 */

import {
  isServerEnabled,
  isSkillRootEnabled,
  parseExtensionsSettings,
} from '../../packages/extensions/dist/index.js';

export const name = 'extension-policy';

const flag = (condition) => (condition ? 1 : 0);

const settings = (value) => parseExtensionsSettings(JSON.stringify(value));

const parseQuietly = (raw) => {
  try {
    return { settings: parseExtensionsSettings(raw) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

// The repair recognises a fixed set of boolean flags, so every literal needs its own case: dropping
// one flag from the set is otherwise invisible.
const serenaBooleanFlags = [
  '--enable-web-dashboard',
  '--enable-gui-log-window',
  '--open-web-dashboard',
  '--trace-lsp-communication',
];

const validPolicy = {
  id: 'policy-1',
  resourceId: 'skill:ask-matt',
  resourceType: 'skill',
  mandatory: true,
  enforcement: 'EVERY_SESSION',
  directive: 'route the task',
};

export async function run() {
  const malformed = parseQuietly('{"mode": "allowlist"');
  const emptyRaw = parseQuietly('');
  const absent = parseQuietly(undefined);
  const nulled = parseQuietly(null);

  const disabledWins = settings({
    mode: 'allowlist',
    disabledServers: ['srv'],
    enabledServers: ['srv'],
  });

  const allowlist = settings({ mode: 'allowlist', enabledServers: ['srv'] });

  const extraServers = settings({
    extraMcpServers: {
      empty: { command: '   ' },
      commandless: { args: ['--x'] },
      real: { command: 'node', args: ['a', 1, 'b'], env: { KEEP: 'v', DROP: 2 } },
    },
  });

  const serena = settings({
    extraMcpServers: {
      serena: {
        command: '/usr/local/bin/serena',
        args: ['start-mcp-server', '--enable-web-dashboard'],
      },
      other: {
        command: '/usr/local/bin/serena',
        args: ['start-mcp-server', '--enable-web-dashboard'],
      },
    },
  });

  // The repair is about Serena's own CLI, so each guard needs its own settings blob with the server
  // actually named `serena`: a differently named entry would pass for the wrong reason.
  const serenaWrongCommand = settings({
    extraMcpServers: {
      serena: { command: '/usr/bin/node', args: ['start-mcp-server', '--enable-web-dashboard'] },
    },
  });
  const serenaNotStarting = settings({
    extraMcpServers: {
      serena: { command: '/usr/local/bin/serena', args: ['--enable-web-dashboard'] },
    },
  });

  // The real legacy case is a boolean flag followed by another option: the flag would swallow that
  // option, so `false` has to go between them, not merely at the end of the argument list.
  const serenaTwoFlags = settings({
    extraMcpServers: {
      serena: {
        command: '/usr/local/bin/serena',
        args: ['start-mcp-server', '--enable-web-dashboard', '--trace-lsp-communication'],
      },
    },
  });
  const serenaFlagArgs = (flag) => settings({
    extraMcpServers: {
      serena: { command: '/usr/local/bin/serena', args: ['start-mcp-server', flag] },
    },
  }).extraMcpServers.serena?.args?.join(' ');

  const policies = settings({
    policies: [
      validPolicy,
      { ...validPolicy, id: 'policy-2', mandatory: 'yes' },
      { ...validPolicy, id: 'policy-3', resourceType: 'workspace' },
      { ...validPolicy, id: 'policy-4', directive: '  route\n\n the   task ' },
      { ...validPolicy, id: 'x'.repeat(129) },
      { ...validPolicy, id: 'policy-5', requiredTools: ['tool_a', 7, ' tool_b '] },
    ],
  });

  // Every mandatory field has a declared bound, so each empty or oversized value is its own way to
  // be refused; a suite that only checks one of them leaves the others free to drift.
  const bounded = settings({
    policies: [
      validPolicy,
      { ...validPolicy, id: '' },
      { ...validPolicy, id: 'bounded-2', resourceId: '' },
      { ...validPolicy, id: 'bounded-3', enforcement: '' },
      { ...validPolicy, id: 'bounded-4', enforcement: 'e'.repeat(129) },
      { ...validPolicy, id: 'bounded-5', directive: '' },
      { ...validPolicy, id: 'bounded-6', directive: 'd'.repeat(4097) },
      { ...validPolicy, id: 'bounded-7', resourceId: 'r'.repeat(513) },
    ],
  });

  // Every optional list field is filtered and trimmed the same way, so one padded fixture has to
  // cover all three: dropping a field's mapping would otherwise pass silently.
  const paddedLists = settings({
    policies: [{
      ...validPolicy,
      id: 'policy-lists',
      requiredTools: [' tool_a ', ' tool_b '],
      requiredCapabilities: ['  cap_a  ', '', 'cap_b'],
      readOnlyTools: [' read_a ', 5],
    }],
  });

  const metrics = {
    // A disabled server stays disabled even when the same settings also allowlist it: the two lists
    // are not a vote, and checking the allowlist first would silently re-enable it.
    disabledBeatsAllowlistEnabled: flag(
      isServerEnabled('srv', disabledWins) === false,
    ),
    allowlistEnablesListed: flag(isServerEnabled('srv', allowlist) === true),
    allowlistDisablesUnlisted: flag(isServerEnabled('other', allowlist) === false),
    enableAllEnablesUnlisted: flag(
      isServerEnabled('other', settings({ mode: 'enable_all' })) === true,
    ),
    // Matching is on the trimmed, lower-cased name on both sides; a stray space or a capital must not
    // make a disabled server look absent from the list.
    disabledMatchIgnoresCaseAndSpace: flag(
      isServerEnabled('srv', settings({ disabledServers: ['  SrV  '] })) === false,
    ),
    allowlistMatchIgnoresCaseAndSpace: flag(
      isServerEnabled('srv', settings({ mode: 'allowlist', enabledServers: [' SRV '] })) === true,
    ),
    // The name being looked up is normalised too, not only the entry it is compared against.
    lookupNameNormalised: flag(
      isServerEnabled('  SRV ', settings({ disabledServers: ['srv'] })) === false,
    ),
    // Only the exact `allowlist` literal narrows the surface. An unknown mode is enable_all, so a
    // typo cannot be mistaken for a policy that hides servers.
    unknownModeFallsBackToEnableAll: flag(
      isServerEnabled('other', settings({ mode: 'allow-list' })) === true,
    ),
    // No settings means the widest surface the product allows, stated literally: a default that
    // quietly narrows to `allowlist` would hide every server on a fresh install.
    emptyRawUsesDefaults: flag(
      emptyRaw.settings?.mode === 'enable_all'
        && emptyRaw.settings?.disabledServers.length === 0,
    ),
    // A missing blob is the same case as an empty one: no settings must not mean no defaults.
    absentSettingsUsesDefaults: flag(
      absent.error === undefined
        && nulled.error === undefined
        && absent.settings?.mode === 'enable_all'
        && nulled.settings?.disabledServers.length === 0,
    ),
    // Unreadable settings must not throw and must not narrow or widen anything: the defaults decide.
    malformedJsonUsesDefaults: flag(
      malformed.error === undefined
        && malformed.settings?.mode === 'enable_all'
        && isServerEnabled('other', malformed.settings) === true,
    ),
    // A blank disable entry must not match an empty name: the filter drops it, so it cannot
    // normalise to '' and disable everything a caller happens to look up with no name.
    blankServerEntryIgnored: flag(
      isServerEnabled('', settings({ disabledServers: ['   '] })) === true,
    ),
    // A settings version the schema cannot represent is dropped rather than stored as given.
    invalidSettingsVersionDropped: flag(
      settings({ settingsVersion: -1 }).settingsVersion === undefined
        && settings({ settingsVersion: 1.5 }).settingsVersion === undefined
        && settings({ settingsVersion: 3 }).settingsVersion === 3,
    ),
    mandatoryServersOverrideHonoured: flag(
      settings({ mandatoryMcpServers: ['only-one'] }).mandatoryMcpServers.length === 1,
    ),
    // Skill roots are compared as normalised paths: separators, a trailing slash and case are not
    // part of the identity, so one written differently still matches its disable entry.
    disabledSkillRootIgnoresSeparators: flag(
      isSkillRootEnabled('/home/eval/Skills/', settings({ disabledSkillRoots: ['\\home\\eval\\skills'] })) === false,
    ),
    unlistedSkillRootEnabled: flag(
      isSkillRootEnabled('/home/eval/other', settings({ disabledSkillRoots: ['/home/eval/skills'] })) === true,
    ),
    // A launch config without a command cannot be launched, so it is dropped instead of kept as a
    // half-entry that fails later at spawn time.
    extraServerRequiresCommand: flag(
      Object.keys(extraServers.extraMcpServers).join(',') === 'real',
    ),
    extraServerFiltersNonStringArgsAndEnv: flag(
      extraServers.extraMcpServers.real?.args?.join(',') === 'a,b'
        && Object.keys(extraServers.extraMcpServers.real?.env ?? {}).join(',') === 'KEEP',
    ),
    // The legacy Serena repair appends `false` to a boolean flag that would otherwise swallow the
    // next argument, and only for a Serena command that is starting the MCP server.
    serenaBooleanFlagRepaired: flag(
      serena.extraMcpServers.serena?.args?.join(' ') === 'start-mcp-server --enable-web-dashboard false',
    ),
    serenaRepairScopedToSerena: flag(
      serena.extraMcpServers.other?.args?.join(' ') === 'start-mcp-server --enable-web-dashboard',
    ),
    // The name alone does not earn the repair: the command must be Serena's and it must be starting
    // the MCP server, so an unrelated `serena`-named entry keeps its arguments untouched.
    serenaRepairRequiresSerenaCommand: flag(
      serenaWrongCommand.extraMcpServers.serena?.args?.join(' ') === 'start-mcp-server --enable-web-dashboard',
    ),
    serenaRepairRequiresMcpServerArg: flag(
      serenaNotStarting.extraMcpServers.serena?.args?.join(' ') === '--enable-web-dashboard',
    ),
    // One flag followed by another option is the swallow case the repair exists for, and each known
    // flag literal is repaired on its own, so removing either the branch or a literal moves a number.
    serenaRepairInsertsBeforeFollowingOption: flag(
      serenaTwoFlags.extraMcpServers.serena?.args?.join(' ')
        === 'start-mcp-server --enable-web-dashboard false --trace-lsp-communication false',
    ),
    serenaRepairCoversEveryBooleanFlag: flag(
      serenaBooleanFlags.every((flag) => serenaFlagArgs(flag) === `start-mcp-server ${flag} false`),
    ),
    // A policy entry is admitted only when every mandatory field is the declared shape: a truthy
    // string is not a boolean, an unknown resource type is not a policy, and an oversized id is not
    // truncated into one.
    policyEntryRequiresDeclaredShape: flag(
      policies.policies?.length === 3
        && policies.policies.every((entry) => entry.mandatory === true && entry.resourceType === 'skill'),
    ),
    policyEntryRejectsOutOfBoundsFields: flag(
      bounded.policies?.length === 1 && bounded.policies[0]?.id === 'policy-1',
    ),
    policyDirectiveWhitespaceCollapsed: flag(
      policies.policies?.some((entry) => entry.id === 'policy-4' && entry.directive === 'route the task') === true,
    ),
    policyToolListsTrimmed: flag(
      policies.policies?.some((entry) => entry.id === 'policy-5' && entry.requiredTools?.join(',') === 'tool_a,tool_b') === true,
    ),
    policyOptionalListsFilteredAndTrimmed: flag(
      paddedLists.policies?.length === 1
        && paddedLists.policies[0]?.requiredCapabilities?.join(',') === 'cap_a,cap_b'
        && paddedLists.policies[0]?.readOnlyTools?.join(',') === 'read_a'
        && paddedLists.policies[0]?.requiredTools?.join(',') === 'tool_a,tool_b',
    ),
  };

  // Every metric is a boolean turned into 1/0: one silently enabled server or one silently dropped
  // policy has to move a number, not just a test name.
  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
