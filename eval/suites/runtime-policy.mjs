/**
 * Runtime policy reconciliation (#131, #140 runtime-policy suite).
 *
 * `runtime-policy.ts` turns persisted extension settings into the policy list the prompt carries:
 * which defaults survive, which legacy mandatory servers are still pinned, which resources are
 * available, and what the `ready` verdict is. Nothing else asserts that shape, and every rule here
 * is a decision — a retired name that comes back, a native provider that gets pinned as a child, a
 * mandatory server that blocks readiness — so each one is pinned.
 *
 * Every metric is an invariant: a wrong rule turns a `1` into a `0`.
 */

import { configuredPolicies, reconcileRuntimePolicies } from '../../packages/extensions/dist/index.js';

export const name = 'runtime-policy';

const settings = (overrides = {}) => ({
  mode: 'allowlist',
  disabledServers: [],
  enabledServers: [],
  disabledSkillRoots: [],
  extraSkillRoots: [],
  extraMcpServers: {},
  mandatoryMcpServers: [],
  ...overrides,
});

const server = (name, overrides = {}) => ({
  name,
  source: 'config',
  enabled: true,
  excluded: false,
  config: { command: 'node' },
  ...overrides,
});

const skill = (id, name = id) => ({
  id,
  name,
  description: '',
  source: 'bundled',
  trustTier: 'bundled',
  rootPath: '/skills',
  skillPath: `/skills/${id}/SKILL.md`,
});

const policy = (overrides) => ({
  id: 'custom:policy',
  resourceId: 'custom-resource',
  resourceType: 'skill',
  mandatory: false,
  enforcement: 'ON_DEMAND',
  directive: 'A custom policy.',
  ...overrides,
});

const ids = (policies) => policies.map((entry) => entry.id);
const byId = (snapshot, id) => snapshot.policies.find((entry) => entry.id === id);

const DEFAULT_IDS = [
  'session-start:ask-matt',
  'memory:workspace-selective',
  'code:pre-edit-context',
  'code-safety:godkiller',
  'optional:sequentialthinking',
  'optional:context7',
  'optional:filesystem',
  'optional:ui-skills',
];

// The default set needs the ask-matt skill and every native capability to be available, so these
// two fixtures are what a healthy installation looks like.
const healthySkills = [skill('ask-matt')];
const healthySettings = settings();

export async function run() {
  const defaults = configuredPolicies(healthySettings);

  // Retired names are matched case-insensitively, so a differently-cased spelling is still retired.
  // An unrelated child server is configured here on purpose: the retired-name rule must key on the
  // name it is asked about, not on whether any extra server exists at all.
  // The document declares its own empty policy list, so the default set cannot cover these names
  // first: the retirement rule is the only thing that can keep them out.
  const retiredNames = configuredPolicies(
    settings({
      policies: [],
      mandatoryMcpServers: ['MEMORY', 'Thai-RAG-MCP', 'GodKiller'],
      extraMcpServers: { unrelated: { command: 'node' } },
    }),
  );
  const legacyPin = configuredPolicies(settings({ mandatoryMcpServers: ['  Custom-Server  '] }));
  const legacyPinned = legacyPin.find((entry) => entry.id === 'legacy:mandatory:custom-server');

  // A retired name the user also declares as their own server is their configuration, not the
  // built-in topology, so it is pinned again.
  const userRetired = configuredPolicies(
    settings({ mandatoryMcpServers: ['MEMORY'], extraMcpServers: { ' memory ': { command: 'node' } } }),
  );

  // Native names are matched case-insensitively and trimmed on both sides: a padded or
  // differently-cased provider is still a provider, and the same holds for the user's exception.
  const nativePolicyDropped = configuredPolicies(
    settings({
      policies: [policy({ id: 'policy:workspace', resourceType: 'server', resourceId: ' memory ' })],
      extraMcpServers: { unrelated: { command: 'node' } },
    }),
  );
  const nativePolicyKept = configuredPolicies(
    settings({
      policies: [policy({ id: 'native:memory', resourceType: 'server', resourceId: 'memory' })],
      extraMcpServers: { memory: { command: 'node' } },
    }),
  );
  const nativePolicyDroppedMixed = configuredPolicies(
    settings({
      policies: [policy({ id: 'policy:mixed', resourceType: 'server', resourceId: ' Memory ' })],
      extraMcpServers: { unrelated: { command: 'node' } },
    }),
  );
  const nativePolicyKeptMixed = configuredPolicies(
    settings({
      policies: [policy({ id: 'policy:mixed', resourceType: 'server', resourceId: ' MEMORY ' })],
      extraMcpServers: { ' MEMORY ': { command: 'node' } },
    }),
  );
  // The provider filter only applies to server policies: a skill that happens to be named like a
  // native provider is the user's own resource.
  const nativeNameSkill = configuredPolicies(
    settings({
      policies: [
        policy({ id: 'skill:memory-name', resourceType: 'skill', resourceId: 'memory' }),
        policy({ id: 'cap:memory-name', resourceType: 'capability', resourceId: 'memory', requiredCapabilities: ['rag_recall'] }),
      ],
    }),
  );
  // A second native provider is checked as well, so the set cannot quietly lose an entry.
  const thaiRagDiscovered = reconcileRuntimePolicies(healthySettings, [server('thai-rag-mcp')], healthySkills);

  const explicitOnly = configuredPolicies(settings({ policies: [policy({ id: 'only:policy' })] }));
  // The two sides of the comparison are spelled differently on purpose — '  Custom-Server  '
  // declared, ' CUSTOM-SERVER ' pinned — so a comparison that normalizes neither side, or only one,
  // keeps the duplicate pin and fails.
  const deduped = configuredPolicies(
    settings({
      policies: [policy({ id: 'declared:custom', resourceType: 'server', resourceId: '  Custom-Server  ' })],
      mandatoryMcpServers: [' CUSTOM-SERVER '],
    }),
  );
  // Only a *server* policy covers a server name: a capability that happens to be named like the
  // mandatory server must not suppress its pin. Dropping the `resourceType === 'server'` filter when
  // the covered set is built loses this entry entirely.
  const nonServerCover = configuredPolicies(
    settings({
      policies: [
        policy({ id: 'cap:server-name', resourceType: 'capability', resourceId: 'custom-server', requiredCapabilities: ['rag_recall'] }),
        policy({ id: 'skill:server-name', resourceType: 'skill', resourceId: 'other-server' }),
      ],
      mandatoryMcpServers: ['custom-server', 'other-server'],
    }),
  );
  const blankNames = configuredPolicies(settings({ mandatoryMcpServers: ['   ', ''] }));
  const repeatedNames = configuredPolicies(settings({ mandatoryMcpServers: ['custom-server', ' CUSTOM-Server '] }));

  const ready = reconcileRuntimePolicies(healthySettings, [], healthySkills);
  const missingMandatorySkill = reconcileRuntimePolicies(healthySettings, [], []);
  // A mandatory capability that names something the installation does not have blocks readiness
  // just as a missing skill does: readiness is not limited to skills.
  const missingMandatoryCapability = reconcileRuntimePolicies(
    settings({
      policies: [policy({ id: 'cap:mandatory-missing', resourceType: 'capability', mandatory: true, requiredCapabilities: ['not_a_capability'] })],
    }),
    [],
    healthySkills,
  );
  const missingMandatoryServer = reconcileRuntimePolicies(
    settings({ mandatoryMcpServers: ['custom-server'] }),
    [],
    healthySkills,
  );

  const availableServer = reconcileRuntimePolicies(
    settings({ mandatoryMcpServers: ['custom-server'] }),
    [server('custom-server')],
    healthySkills,
  );
  const excludedServer = reconcileRuntimePolicies(
    settings({ mandatoryMcpServers: ['custom-server'] }),
    [server('custom-server', { excluded: true, exclusionReason: 'policy' })],
    healthySkills,
  );
  const disabledServer = reconcileRuntimePolicies(
    settings({ mandatoryMcpServers: ['custom-server'] }),
    [server('custom-server', { enabled: false })],
    healthySkills,
  );
  // A live server keeps its own spelling, including its surrounding whitespace; the pin matches
  // case-insensitively and trimmed.
  const renamedServer = reconcileRuntimePolicies(
    settings({ mandatoryMcpServers: ['custom-server'] }),
    [server('  Custom-Server  ')],
    healthySkills,
  );

  const unknownCapability = reconcileRuntimePolicies(
    settings({
      policies: [policy({ id: 'cap:unknown', resourceType: 'capability', requiredCapabilities: ['rag_recall', 'not_a_capability'] })],
    }),
    [],
    healthySkills,
  );
  const knownCapability = reconcileRuntimePolicies(
    settings({
      policies: [policy({ id: 'cap:known', resourceType: 'capability', resourceId: 'Custom-Resource', requiredCapabilities: ['rag_recall', 'rag_remember'] })],
    }),
    [],
    healthySkills,
  );
  const skillByName = reconcileRuntimePolicies(
    settings({ policies: [policy({ id: 'skill:by-name', resourceId: '  ask-matt  ' })] }),
    [],
    [skill('By-Name-Id', ' Ask-Matt ')],
  );
  // The id match has to stand on its own: here the stored name is unrelated, so a lookup that only
  // compared names would miss it.
  const skillById = reconcileRuntimePolicies(
    settings({ policies: [policy({ id: 'skill:by-id', resourceId: 'ask-matt' })] }),
    [],
    [skill('ask-matt', 'Ask Matt Human')],
  );
  // An id is an identifier, not a display name: a differently-cased id is not the same skill, and
  // the stored name here does not match either.
  const skillIdCaseVariant = reconcileRuntimePolicies(
    settings({ policies: [policy({ id: 'skill:by-variant', resourceId: 'ASK-MATT' })] }),
    [],
    [skill('ask-matt', 'Ask Matt Human')],
  );

  const autoRouted = reconcileRuntimePolicies(healthySettings, [server('local-server')], healthySkills);
  // Discovery reports the spelling it found; the routed entry keeps it, so a consumer resolves the
  // live server rather than the normalized key. The name is padded, so the key is trimmed.
  const autoRoutedCase = reconcileRuntimePolicies(healthySettings, [server(' Local-Server ')], healthySkills);
  const coveredServer = reconcileRuntimePolicies(
    settings({ policies: [policy({ id: 'declared:local', resourceType: 'server', resourceId: '  Local-Server  ' })] }),
    [server(' Local-Server ')],
    healthySkills,
  );
  // The same coverage rule, from the other side: a capability or skill named like a discovered
  // server does not cover it, so it is still auto-routed. Dropping the type filter when the covered
  // set is built silently stops both of these from being routed at all.
  const nonServerCoverDiscovered = reconcileRuntimePolicies(
    settings({
      policies: [
        policy({ id: 'cap:local-name', resourceType: 'capability', resourceId: 'local-server', requiredCapabilities: ['rag_recall'] }),
        policy({ id: 'skill:remote-name', resourceType: 'skill', resourceId: 'remote-server' }),
      ],
    }),
    [server('local-server'), server('remote-server')],
    healthySkills,
  );
  // Another child server is configured, but not this one, so the provider stays unrouted.
  const nativeDiscovered = reconcileRuntimePolicies(
    settings({ extraMcpServers: { unrelated: { command: 'node' } } }),
    [server(' Memory ')],
    healthySkills,
  );
  const excludedDiscovered = reconcileRuntimePolicies(healthySettings, [server('local-server', { excluded: true })], healthySkills);
  const disabledDiscovered = reconcileRuntimePolicies(healthySettings, [server('local-server', { enabled: false })], healthySkills);
  const userNativeDiscovered = reconcileRuntimePolicies(
    settings({ extraMcpServers: { ' Memory ': { command: 'node' } } }),
    [server('memory')],
    healthySkills,
  );

  return {
    metrics: {
      // The default set survives when the document predates the policies field, so an upgraded
      // installation keeps its guidance without a migration writing it back.
      keepsDefaultPolicies: ids(defaults).join(',') === DEFAULT_IDS.join(',') ? 1 : 0,
      // A retired built-in name never synthesizes a mandatory pin again.
      retiredNamesNeverPinned: retiredNames.some((entry) => entry.id.startsWith('legacy:mandatory:')) ? 0 : 1,
      // A name that is not a retired built-in is still pinned, and the pin carries the session
      // enforcement and names the server the user asked for.
      synthesizesLegacyPin:
        legacyPinned !== undefined
          && legacyPinned.mandatory === true
          && legacyPinned.enforcement === 'EVERY_SESSION'
          && legacyPinned.resourceId === 'Custom-Server'
          ? 1
          : 0,
      // Trimming and lowercasing is what makes the pin match a declared name later; the spelling
      // the user wrote is preserved in `resourceId`.
      trimsAndLowercasesNames:
        legacyPinned !== undefined && legacyPinned.id === 'legacy:mandatory:custom-server' && legacyPinned.resourceId === 'Custom-Server' ? 1 : 0,
      // A retired name the user also configures as their own server is their configuration.
      keepsUserConfiguredRetiredName: userRetired.some((entry) => entry.id === 'legacy:mandatory:memory') ? 1 : 0,
      // A native provider is not a child server: a stored policy that names one is dropped, because
      // the capability path is what serves it now. The name is matched trimmed and case-insensitively,
      // so a padded or differently-cased provider is dropped too.
      dropsNativeProviderPolicy:
        nativePolicyDropped.some((entry) => entry.resourceId.trim().toLowerCase() === 'memory') ? 0 : 1,
      dropsNativeProviderPolicyCaseInsensitively:
        nativePolicyDroppedMixed.some((entry) => entry.resourceId.trim().toLowerCase() === 'memory') ? 0 : 1,
      // The filter is about servers: a skill that happens to carry a native provider's name is the
      // user's own resource and survives.
      nativeProviderFilterOnlyAppliesToServers:
        nativeNameSkill.some((entry) => entry.id === 'skill:memory-name')
          && nativeNameSkill.some((entry) => entry.id === 'cap:memory-name')
          ? 1
          : 0,
      // Unless the user really does run a child server under that name.
      keepsUserConfiguredNativeProvider: nativePolicyKept.some((entry) => entry.resourceId === 'memory') ? 1 : 0,
      // The exception is matched trimmed and case-insensitively on both sides as well.
      keepsUserConfiguredNativeProviderCaseInsensitively:
        nativePolicyKeptMixed.some((entry) => entry.resourceId.trim().toLowerCase() === 'memory') ? 1 : 0,
      // An explicit list replaces the defaults rather than merging with them.
      explicitPoliciesReplaceDefaults: explicitOnly.length === 1 && explicitOnly[0].id === 'only:policy' ? 1 : 0,
      // A name already covered by a declared server policy is not pinned twice — and the entry that
      // survives is the declared one, not a legacy pin that displaced it.
      dedupesAgainstDeclaredServer: deduped.length === 1 && deduped[0].id === 'declared:custom' ? 1 : 0,
      // A cover is only a cover when it is a server policy: the capability and the skill here carry
      // the mandatory servers' names, and both pins must still be emitted.
      onlyServerPoliciesCoverServerNames:
        nonServerCover.length === 4
          && ids(nonServerCover).join(',') === 'cap:server-name,skill:server-name,legacy:mandatory:custom-server,legacy:mandatory:other-server'
          ? 1
          : 0,
      // The same name listed twice is still one pin.
      dedupesRepeatedNames:
        repeatedNames.filter((entry) => entry.id.startsWith('legacy:mandatory:')).length === 1 ? 1 : 0,
      // Blank names are not servers.
      ignoresBlankNames: blankNames.some((entry) => entry.id.startsWith('legacy:mandatory:')) ? 0 : 1,
      // Ready means every mandatory non-server policy resolved: the default skill is present and
      // the native capabilities exist.
      readyWhenMandatoryNonServerAvailable: ready.ready === true ? 1 : 0,
      // A mandatory skill the installation does not have blocks readiness.
      missingMandatorySkillBlocksReady: missingMandatorySkill.ready === false ? 1 : 0,
      // And so does a mandatory capability, so readiness is not restricted to skills.
      missingMandatoryCapabilityBlocksReady: missingMandatoryCapability.ready === false ? 1 : 0,
      // A mandatory *server* is not part of the ready verdict: the child MCP connection is reported
      // separately, and a missing one must not make the whole policy list unready.
      missingMandatoryServerKeepsReady: missingMandatoryServer.ready === true ? 1 : 0,
      // Availability of a server policy is the live connection state, not the stored setting alone.
      // An enabled, non-excluded server is the positive case the two refusals below are measured
      // against.
      serverAvailableWhenPresent:
        byId(availableServer, 'legacy:mandatory:custom-server')?.available === true
          && byId(availableServer, 'legacy:mandatory:custom-server')?.resolvedResourceId === 'custom-server'
          ? 1
          : 0,
      serverUnavailableWhenExcluded:
        byId(excludedServer, 'legacy:mandatory:custom-server')?.available === false ? 1 : 0,
      serverUnavailableWhenDisabled:
        byId(disabledServer, 'legacy:mandatory:custom-server')?.available === false ? 1 : 0,
      // A matched server contributes its own spelling, so a consumer resolves the live resource.
      serverResolvesLiveName:
        byId(renamedServer, 'legacy:mandatory:custom-server')?.resolvedResourceId === '  Custom-Server  ' ? 1 : 0,
      // A capability policy is available only when every capability it names exists; the unknown
      // one is the whole difference between these two fixtures.
      capabilityNeedsEveryRequirement:
        byId(unknownCapability, 'cap:unknown')?.available === false
          && byId(unknownCapability, 'cap:unknown')?.resolvedResourceId === undefined
          && byId(knownCapability, 'cap:known')?.available === true
          ? 1
          : 0,
      // An available capability policy resolves to the native resource id, so a consumer routes to
      // the capability rather than to a child server.
      capabilityResolvesNativeId: byId(knownCapability, 'cap:known')?.resolvedResourceId === 'native:Custom-Resource' ? 1 : 0,
      // A skill policy matches by name, case-insensitively, and resolves to the stored id exactly —
      // the id here is not lowercase, so a lowercased copy is a different skill.
      skillResolvesByName: byId(skillByName, 'skill:by-name')?.resolvedResourceId === 'By-Name-Id' ? 1 : 0,
      // And by id, when the stored name does not match at all.
      skillResolvesById: byId(skillById, 'skill:by-id')?.resolvedResourceId === 'ask-matt' ? 1 : 0,
      // A case-variant id is a different id: matching it would let a typo resolve a skill.
      skillIdIsCaseSensitive:
        byId(skillIdCaseVariant, 'skill:by-variant')?.available === false
          && byId(skillIdCaseVariant, 'skill:by-variant')?.resolvedResourceId === undefined
          ? 1
          : 0,
      // A discovered server nobody declared is auto-routed instead of silently ignored, and the
      // entry carries the shape a consumer reads: server type, non-mandatory, discovered source.
      autoRoutesDiscoveredServer:
        byId(autoRouted, 'auto:server:local-server')?.enforcement === 'AUTO_ROUTE'
          && byId(autoRouted, 'auto:server:local-server')?.available === true
          && byId(autoRouted, 'auto:server:local-server')?.resourceType === 'server'
          && byId(autoRouted, 'auto:server:local-server')?.mandatory === false
          && byId(autoRouted, 'auto:server:local-server')?.source === 'discovered'
          ? 1
          : 0,
      // The routed entry keeps the live spelling in both fields, not the normalized key.
      autoRouteKeepsLiveName:
        byId(autoRoutedCase, 'auto:server:local-server')?.resourceId === ' Local-Server '
          && byId(autoRoutedCase, 'auto:server:local-server')?.resolvedResourceId === ' Local-Server '
          ? 1
          : 0,
      // A server a policy already covers is not auto-routed twice, and the declared entry itself
      // resolves the live spelling, so the coverage check trims rather than losing the resource.
      autoRouteSkipsCoveredServer:
        byId(coveredServer, 'auto:server:local-server') === undefined
          && byId(coveredServer, 'declared:local')?.resolvedResourceId === ' Local-Server '
          ? 1
          : 0,
      // Coverage is typed here too: a capability named like one server and a skill named like
      // another leave both discovered servers routable.
      autoRouteIgnoresNonServerCovers:
        byId(nonServerCoverDiscovered, 'auto:server:local-server')?.source === 'discovered'
          && byId(nonServerCoverDiscovered, 'auto:server:remote-server')?.source === 'discovered'
          && ids(nonServerCoverDiscovered.policies).filter((id) => id.startsWith('auto:server:')).length === 2
          ? 1
          : 0,
      // A native provider is never auto-routed as a child server, whatever its spelling.
      autoRouteSkipsNativeProvider:
        nativeDiscovered.policies.some((entry) => entry.id.startsWith('auto:server:') && entry.id.slice('auto:server:'.length).trim().toLowerCase() === 'memory')
          || thaiRagDiscovered.policies.some((entry) => entry.id.startsWith('auto:server:') && entry.id.slice('auto:server:'.length).trim().toLowerCase() === 'thai-rag-mcp')
          ? 0
          : 1,
      // Unless the user configures it, which is the same exception the configured path makes.
      autoRouteKeepsUserConfiguredNative: byId(userNativeDiscovered, 'auto:server:memory') !== undefined ? 1 : 0,
      // An excluded server is not routed.
      autoRouteSkipsExcludedServer: byId(excludedDiscovered, 'auto:server:local-server') === undefined ? 1 : 0,
      // Nor is a disabled one: discovery reports it, but the policy list must not route to it.
      autoRouteSkipsDisabledServer: byId(disabledDiscovered, 'auto:server:local-server') === undefined ? 1 : 0,
      // Priority is positional over the final list, so a consumer that sorts by it sees one order.
      prioritiesAreSequential:
        autoRouted.policies.every((entry, index) => entry.priority === `P${index + 1}`) ? 1 : 0,
    },
    direction: Object.fromEntries(
      [
        'keepsDefaultPolicies',
        'retiredNamesNeverPinned',
        'synthesizesLegacyPin',
        'trimsAndLowercasesNames',
        'keepsUserConfiguredRetiredName',
        'dropsNativeProviderPolicy',
        'dropsNativeProviderPolicyCaseInsensitively',
        'nativeProviderFilterOnlyAppliesToServers',
        'keepsUserConfiguredNativeProvider',
        'keepsUserConfiguredNativeProviderCaseInsensitively',
        'explicitPoliciesReplaceDefaults',
        'dedupesAgainstDeclaredServer',
        'onlyServerPoliciesCoverServerNames',
        'dedupesRepeatedNames',
        'ignoresBlankNames',
        'readyWhenMandatoryNonServerAvailable',
        'missingMandatorySkillBlocksReady',
        'missingMandatoryCapabilityBlocksReady',
        'missingMandatoryServerKeepsReady',
        'serverAvailableWhenPresent',
        'serverUnavailableWhenExcluded',
        'serverUnavailableWhenDisabled',
        'serverResolvesLiveName',
        'capabilityNeedsEveryRequirement',
        'capabilityResolvesNativeId',
        'skillResolvesByName',
        'skillResolvesById',
        'skillIdIsCaseSensitive',
        'autoRoutesDiscoveredServer',
        'autoRouteKeepsLiveName',
        'autoRouteSkipsCoveredServer',
        'autoRouteIgnoresNonServerCovers',
        'autoRouteSkipsNativeProvider',
        'autoRouteKeepsUserConfiguredNative',
        'autoRouteSkipsExcludedServer',
        'autoRouteSkipsDisabledServer',
        'prioritiesAreSequential',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
