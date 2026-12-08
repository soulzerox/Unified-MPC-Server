/**
 * User settings normalisation (#140 user-settings suite).
 *
 * These helpers turn whatever is stored in the settings table into a value the desktop app acts on,
 * and they are total: bad input never throws, it falls back. That makes them easy to test for
 * "returns something" and hard to test for "returns the right thing", so every helper is pinned on a
 * value the wrong normalisation would change — the trimmed key, the dropped empty entry, the
 * fallback of the one invalid field while its neighbours survive, the exact default object.
 */

import {
  DEFAULT_CODEX_TOOLS_ENABLED,
  DEFAULT_CUSTOM_PERMISSION_SETTINGS,
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_POLL_WAIT_SECONDS,
  DEFAULT_PROCESS_TIMEOUT_MS,
  DEFAULT_RECOVERY_RETENTION_DAYS,
  DEFAULT_SHELL_SYNCHRONOUS_WAIT_SECONDS,
  DEFAULT_TUNNEL_MAX_AUTO_RESTARTS,
  DEFAULT_UPDATE_INTERVAL_MINUTES,
  MAX_CONFIGURABLE_WAIT_SECONDS,
  MIN_CONFIGURABLE_WAIT_SECONDS,
  USER_SETTING_KEYS,
  parseCloseBehavior,
  parseCustomPermissionSettings,
  parseIntegerSetting,
  parsePathList,
  parseStringRecordSetting,
  serializeCustomPermissionSettings,
  serializePathList,
  serializeStringRecordSetting,
} from '../../packages/shared/dist/index.js';

export const name = 'user-settings';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export async function run() {
  return {
    metrics: {
      // ---- integer settings -------------------------------------------------------------------
      // A stored numeric string in range is honoured, whitespace and all.
      acceptsIntegerInRange:
        parseIntegerSetting('30', 5, 5, 60) === 30 && parseIntegerSetting(' 45 ', 5, 5, 60) === 45 ? 1 : 0,
      // The bounds themselves are inclusive; one step outside each falls back.
      pinsIntegerBounds:
        parseIntegerSetting('5', 5, 5, 60) === 5
          && parseIntegerSetting('60', 60, 5, 60) === 60
          && parseIntegerSetting('4', 5, 5, 60) === 5
          && parseIntegerSetting('61', 60, 5, 60) === 60
          ? 1
          : 0,
      // A fractional, unparsable or missing value is not rounded, coerced to zero or treated as in
      // range: it falls back.
      refusesNonIntegerSetting:
        parseIntegerSetting('5.5', 7, 0, 10) === 7
          && parseIntegerSetting('abc', 7, 0, 10) === 7
          && parseIntegerSetting('-1', 7, 0, 10) === 7
          ? 1
          : 0,
      // An empty string and `null` are numeric zero to `Number`, so they land in range when zero is
      // allowed and fall back when it is not; both answers are pinned so the coercion is visible.
      pinsEmptyStringCoercion:
        parseIntegerSetting('', 7, 0, 10) === 0
          && parseIntegerSetting('', 7, 5, 10) === 7
          && parseIntegerSetting(null, 7, 0, 10) === 0
          && parseIntegerSetting(null, 7, 5, 10) === 7
          ? 1
          : 0,

      // ---- close behavior ---------------------------------------------------------------------
      parsesQuit: parseCloseBehavior('quit') === 'quit' ? 1 : 0,
      // Anything else — including the other accepted word, a different case and a null — is `tray`,
      // so a stored value can never leave the app with no behavior.
      defaultsToTray:
        parseCloseBehavior('tray') === 'tray'
          && parseCloseBehavior('QUIT') === 'tray'
          && parseCloseBehavior('yes') === 'tray'
          && parseCloseBehavior(null) === 'tray'
          ? 1
          : 0,

      // ---- path lists -------------------------------------------------------------------------
      // Semicolons and both newline forms separate entries, and each entry is trimmed.
      splitsOnSeparators:
        same(parsePathList(' /a ; /b\r/c\n/d '), ['/a', '/b', '/c', '/d']) ? 1 : 0,
      // Duplicates are dropped case-insensitively, keeping the first spelling, so `A` and `a` cannot
      // both reach the capability root set.
      dedupesCaseInsensitively:
        same(parsePathList('/a;/A;/b;/B'), ['/a', '/b']) ? 1 : 0,
      // Blank input collapses to the empty list rather than one empty entry.
      ignoresBlankPathLists:
        same(parsePathList(null), [])
          && same(parsePathList(undefined), [])
          && same(parsePathList('   '), [])
          && same(parsePathList(';;'), [])
          ? 1
          : 0,
      // A path may contain spaces; only the outer whitespace is trimmed.
      keepsInteriorSpaces: same(parsePathList(' /a b '), ['/a b']) ? 1 : 0,
      // Serialising normalises the same way, so a round trip cannot accumulate duplicates or blanks.
      serializesPathList:
        serializePathList(['/a', '/A', ' /b ', '']) === '/a;/b'
          && same(parsePathList(serializePathList(['/a', 'B'])), ['/a', 'B'])
          ? 1
          : 0,

      // ---- string record settings -------------------------------------------------------------
      // Keys are trimmed and lowercased, values trimmed, and entries with an empty key or value or a
      // non-string value are dropped.
      parsesStringRecord:
        same(parseStringRecordSetting('{" A ":" x ","b":"","c":1}'), { a: 'x' }) ? 1 : 0,
      // Invalid JSON, a JSON array and the literal `null` are all "no settings", not a throw.
      ignoresInvalidRecordJson:
        same(parseStringRecordSetting(''), {})
          && same(parseStringRecordSetting(null), {})
          && same(parseStringRecordSetting('[]'), {})
          && same(parseStringRecordSetting('not json'), {})
          && same(parseStringRecordSetting('null'), {})
          ? 1
          : 0,
      // Two keys that normalise to the same name resolve to the later value.
      lastNormalizedKeyWins: same(parseStringRecordSetting('{"A":"1","a":"2"}'), { a: '2' }) ? 1 : 0,
      // Serialising applies the same normalisation and emits compact JSON.
      serializesStringRecord:
        serializeStringRecordSetting({ ' A ': ' x ', b: '  ', c: 'y' }) === '{"a":"x","c":"y"}'
          && serializeStringRecordSetting({}) === '{}'
          ? 1
          : 0,

      // ---- custom permission profile ----------------------------------------------------------
      // Every unreadable shape resolves to the exact default object, not a partial one.
      defaultsPermissionProfile:
        same(parseCustomPermissionSettings(null), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && same(parseCustomPermissionSettings(''), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && same(parseCustomPermissionSettings('   '), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && same(parseCustomPermissionSettings('[]'), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && same(parseCustomPermissionSettings('garbage'), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          ? 1
          : 0,
      // Valid decisions survive verbatim, including the permissive ones.
      keepsValidDecisions:
        same(parseCustomPermissionSettings('{"read":"DENY","write":"ALLOW","execute":"ALLOW","dangerous":"ALLOW"}'), {
          read: 'DENY',
          write: 'ALLOW',
          execute: 'ALLOW',
          dangerous: 'ALLOW',
          allowedExecutables: [],
        })
          ? 1
          : 0,
      // One bad decision falls back to that field's own default while its neighbours are kept: an
      // implementation that resets the whole profile on any bad field returns all defaults here.
      fallsBackPerField:
        same(parseCustomPermissionSettings('{"read":"NOPE","write":"ALLOW","execute":"5","dangerous":"ASK"}'), {
          read: 'ALLOW',
          write: 'ALLOW',
          execute: 'ASK',
          dangerous: 'ASK',
          allowedExecutables: [],
        })
          ? 1
          : 0,
      // Decisions are matched case-sensitively, so a lowercase spelling is invalid rather than
      // accepted and upper-cased.
      // `write` is the discriminator, not `read`: its fallback is `ASK`, so an implementation that
      // upper-cases the spelling reports `ALLOW` here and is caught.
      decisionCaseSensitive:
        parseCustomPermissionSettings('{"read":"allow"}').read === 'ALLOW'
          && parseCustomPermissionSettings('{"write":"allow"}').write === 'ASK'
          ? 1
          : 0,
      // Executables are filtered to non-empty strings, trimmed and deduplicated.
      filtersAllowedExecutables:
        same(parseCustomPermissionSettings('{"allowedExecutables":[" a ","","b",1,"a"," b "]}').allowedExecutables, ['a', 'b'])
          ? 1
          : 0,
      // A non-array value means "no executables", not a string split into characters.
      defaultsExecutablesWhenNotArray:
        same(parseCustomPermissionSettings('{"allowedExecutables":"x"}').allowedExecutables, []) ? 1 : 0,
      // Serialising normalises decisions and executables, and re-parsing it yields the same profile.
      serializesPermissionProfile:
        same(JSON.parse(
          serializeCustomPermissionSettings({
            read: 'ALLOW',
            write: 'ASK',
            execute: 'DENY',
            dangerous: 'DENY',
            allowedExecutables: [' a ', 'a', ''],
          }),
        ), { read: 'ALLOW', write: 'ASK', execute: 'DENY', dangerous: 'DENY', allowedExecutables: ['a'] })
          && same(
            parseCustomPermissionSettings(serializeCustomPermissionSettings(DEFAULT_CUSTOM_PERMISSION_SETTINGS)),
            DEFAULT_CUSTOM_PERMISSION_SETTINGS,
          )
          ? 1
          : 0,
      // An invalid decision is replaced by the serialiser's per-field default, never written through.
      serializerFallsBackPerField:
        same(JSON.parse(
          serializeCustomPermissionSettings({
            read: 'x',
            write: 'NOPE',
            execute: 'y',
            dangerous: 'z',
            allowedExecutables: [],
          }),
        ), { read: 'ALLOW', write: 'ASK', execute: 'ASK', dangerous: 'DENY', allowedExecutables: [] })
          ? 1
          : 0,

      // ---- constants are the shipped defaults -------------------------------------------------
      pinsDefaultNumbers:
        DEFAULT_MCP_CALL_TIMEOUT_MS === 60_000
          && DEFAULT_MCP_IDLE_TIMEOUT_MS === 300_000
          && DEFAULT_PROCESS_TIMEOUT_MS === 3_600_000
          && DEFAULT_MCP_POLL_WAIT_SECONDS === 5
          && DEFAULT_SHELL_SYNCHRONOUS_WAIT_SECONDS === 60
          && MIN_CONFIGURABLE_WAIT_SECONDS === 5
          && MAX_CONFIGURABLE_WAIT_SECONDS === 60
          && DEFAULT_UPDATE_INTERVAL_MINUTES === 30
          && DEFAULT_TUNNEL_MAX_AUTO_RESTARTS === 5
          && DEFAULT_RECOVERY_RETENTION_DAYS === 0
          && DEFAULT_CODEX_TOOLS_ENABLED === false
          ? 1
          : 0,
      // The key map is the storage contract: a renamed key silently loses the user's setting, so the
      // exact strings and the count are pinned.
      pinsSettingKeys:
        Object.keys(USER_SETTING_KEYS).length === 30
          && USER_SETTING_KEYS.capabilityRoots === 'capability_roots'
          && USER_SETTING_KEYS.closeBehavior === 'close_behavior'
          && USER_SETTING_KEYS.httpWorkspaceSelection === 'http_workspace_selection_v1'
          && USER_SETTING_KEYS.repositoryMergePolicies === 'repository_merge_policies_v1'
          && USER_SETTING_KEYS.guardedMergeProviderServer === 'guarded_merge_provider_server_v1'
          && USER_SETTING_KEYS.toolAvailability === 'tool_availability_v1'
          ? 1
          : 0,
      // The default profile is a frozen literal with the exact four decisions and no executables; a
      // default that drifts permissive would widen what an unconfigured install may do.
      pinsDefaultProfile:
        Object.isFrozen(DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && same(DEFAULT_CUSTOM_PERMISSION_SETTINGS, {
            read: 'ALLOW',
            write: 'ASK',
            execute: 'ASK',
            dangerous: 'DENY',
            allowedExecutables: [],
          })
          ? 1
          : 0,
    },
    direction: Object.fromEntries(
      [
        'acceptsIntegerInRange',
        'pinsIntegerBounds',
        'refusesNonIntegerSetting',
        'pinsEmptyStringCoercion',
        'parsesQuit',
        'defaultsToTray',
        'splitsOnSeparators',
        'dedupesCaseInsensitively',
        'ignoresBlankPathLists',
        'keepsInteriorSpaces',
        'serializesPathList',
        'parsesStringRecord',
        'ignoresInvalidRecordJson',
        'lastNormalizedKeyWins',
        'serializesStringRecord',
        'defaultsPermissionProfile',
        'keepsValidDecisions',
        'fallsBackPerField',
        'decisionCaseSensitive',
        'filtersAllowedExecutables',
        'defaultsExecutablesWhenNotArray',
        'serializesPermissionProfile',
        'serializerFallsBackPerField',
        'pinsDefaultNumbers',
        'pinsSettingKeys',
        'pinsDefaultProfile',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
