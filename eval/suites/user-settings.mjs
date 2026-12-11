/**
 * User settings normalisation (#140 user-settings suite).
 *
 * These helpers turn whatever is stored in the settings table into a value the desktop app acts on,
 * and they are total: bad input never throws, it falls back. That makes them easy to test for
 * "returns something" and hard to test for "returns the right thing", so every helper is pinned on a
 * value the wrong normalisation would change — the trimmed key, the dropped empty entry, the
 * fallback of the one invalid field while its neighbours survive, the exact default object.
 */

import { isDeepStrictEqual } from 'node:util';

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

// Deep equality that ignores object key order: no consumer of these values depends on the order a
// parser or serialiser happens to declare its keys in, so pinning it would be a false constraint.
// Array order still counts, because the executables list order is observable.
const same = (left, right) => isDeepStrictEqual(left, right);

export async function run() {
  return {
    metrics: {
      // ---- integer settings -------------------------------------------------------------------
      // A stored numeric string in range is honoured, whitespace and all.
      acceptsIntegerInRange:
        parseIntegerSetting('30', 5, 5, 60) === 30 && parseIntegerSetting(' 45 ', 5, 5, 60) === 45 ? 1 : 0,
      // The bounds themselves are inclusive; one step outside each falls back. The fallback differs
      // from both bounds, so an exclusive comparison returns the fallback here instead of the bound.
      pinsIntegerBounds:
        parseIntegerSetting('10', 3, 0, 10) === 10
          && parseIntegerSetting('0', 3, 0, 10) === 0
          && parseIntegerSetting('11', 3, 0, 10) === 3
          && parseIntegerSetting('-1', 3, 0, 10) === 3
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
      // A missing setting is `undefined`, which `Number` turns into `NaN` and so falls back; it must
      // not be defaulted to zero, which would land in range.
      defaultsMissingSetting: parseIntegerSetting(undefined, 7, 0, 10) === 7 ? 1 : 0,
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
          && parseCloseBehavior(' quit ') === 'tray'
          && parseCloseBehavior(null) === 'tray'
          && parseCloseBehavior(undefined) === 'tray'
          ? 1
          : 0,

      // ---- path lists -------------------------------------------------------------------------
      // Semicolons and both newline forms separate entries, and each entry is trimmed. The separator
      // set is exact: a comma is part of a path, not a boundary.
      splitsOnSeparators:
        same(parsePathList(' /a ; /b\r/c\n/d '), ['/a', '/b', '/c', '/d'])
          && same(parsePathList('/a,b;/c'), ['/a,b', '/c'])
          ? 1
          : 0,
      // Duplicates are dropped case-insensitively, keeping the first spelling, so `A` and `a` cannot
      // both reach the capability root set.
      dedupesCaseInsensitively:
        same(parsePathList('/a;/A;/b;/B'), ['/a', '/b'])
          && same(parsePathList('/a; /A'), ['/a'])
          ? 1
          : 0,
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
          && serializePathList(['/A', ' b ']) === '/A;b'
          && same(parsePathList(serializePathList(['/a', 'B'])), ['/a', 'B'])
          ? 1
          : 0,

      // ---- string record settings -------------------------------------------------------------
      // Keys are trimmed and lowercased, values trimmed, and entries with an empty key or value or a
      // non-string value are dropped.
      // Only the key is lowercased: a stored value is a path or a command, and its case matters.
      parsesStringRecord:
        same(parseStringRecordSetting('{" A ":" x ","D":"Y","b":"","c":1}'), { a: 'x', d: 'Y' }) ? 1 : 0,
      // Invalid JSON, a JSON array and the literal `null` are all "no settings", not a throw. The
      // array fixture carries an element, so the `isRecord` array guard is what refuses it: `[]`
      // alone would answer `{}` even without that guard.
      ignoresInvalidRecordJson:
        same(parseStringRecordSetting(''), {})
          && same(parseStringRecordSetting(null), {})
          && same(parseStringRecordSetting(undefined), {})
          && same(parseStringRecordSetting('["a"]'), {})
          && same(parseStringRecordSetting('[]'), {})
          && same(parseStringRecordSetting('"x"'), {})
          && same(parseStringRecordSetting('5'), {})
          && same(parseStringRecordSetting('true'), {})
          && same(parseStringRecordSetting('not json'), {})
          && same(parseStringRecordSetting('null'), {})
          ? 1
          : 0,
      // Both helpers test emptiness after trimming, so a whitespace-only key or value is dropped in
      // either direction rather than stored as an empty one.
      dropsBlankRecordKeys:
        same(parseStringRecordSetting('{"":"x","a":"y"}'), { a: 'y' })
          && same(parseStringRecordSetting('{"  ":"x","a":"y"}'), { a: 'y' })
          && same(parseStringRecordSetting('{"a":"   "}'), {})
          && serializeStringRecordSetting({ '': 'x', a: 'y' }) === '{"a":"y"}'
          && serializeStringRecordSetting({ '  ': 'x', a: 'y' }) === '{"a":"y"}'
          && serializeStringRecordSetting({ a: '   ' }) === '{}'
          && serializeStringRecordSetting({ A: 'Y' }) === '{"a":"Y"}'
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
          && same(parseCustomPermissionSettings(undefined), DEFAULT_CUSTOM_PERMISSION_SETTINGS)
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
      // The returned profile is built field by field, so an unknown or retired key cannot be carried
      // into it, and serialising does not reorder the caller's own executables array.
      ignoresUnknownProfileKeys:
        same(parseCustomPermissionSettings('{"read":"DENY","futureKey":"x","retiredKey":true}'), {
          read: 'DENY',
          write: 'ASK',
          execute: 'ASK',
          dangerous: 'DENY',
          allowedExecutables: [],
        })
          && (() => {
            const values = ['b', ' a '];
            const serialized = serializeCustomPermissionSettings({
              ...DEFAULT_CUSTOM_PERMISSION_SETTINGS,
              futureKey: 'x',
              allowedExecutables: values,
            });
            return same(values, ['b', ' a '])
              && Object.keys(JSON.parse(serialized)).join(',') === 'read,write,execute,dangerous,allowedExecutables';
          })()
          ? 1
          : 0,
      // Decisions are matched case-sensitively, so a lowercase spelling is invalid rather than
      // accepted and upper-cased.
      // `write` is the discriminator, not `read`: its fallback is `ASK`, so an implementation that
      // upper-cases the spelling reports `ALLOW` here and is caught.
      // A padded spelling is invalid too: trimming before the comparison would accept `" ALLOW "`
      // as ALLOW, and for `write` that widens a stored permission from ASK.
      decisionCaseSensitive:
        parseCustomPermissionSettings('{"read":"allow"}').read === 'ALLOW'
          && parseCustomPermissionSettings('{"write":"allow"}').write === 'ASK'
          && parseCustomPermissionSettings(
            '{"read":"ALLOW","write":" ALLOW ","execute":"ASK","dangerous":"DENY"}',
          ).write === 'ASK'
          ? 1
          : 0,
      // Executables are filtered to non-empty strings, trimmed and deduplicated.
      // Entries are trimmed but their case is kept: an executable path is case-sensitive on the
      // filesystem, and deduplication is exact rather than case-insensitive.
      filtersAllowedExecutables:
        same(
          parseCustomPermissionSettings('{"allowedExecutables":[" a ","","  ","B",1,"a"," b "]}').allowedExecutables,
          ['a', 'B', 'b'],
        )
          ? 1
          : 0,
      // A non-array value means "no executables", not a string split into characters.
      defaultsExecutablesWhenNotArray:
        same(parseCustomPermissionSettings('{"read":"DENY","write":"ALLOW","allowedExecutables":"x"}'), {
          read: 'DENY',
          write: 'ALLOW',
          execute: 'ASK',
          dangerous: 'DENY',
          allowedExecutables: [],
        })
          ? 1
          : 0,
      // Serialising normalises decisions and executables, and re-parsing it yields the same profile.
      serializesPermissionProfile:
        same(JSON.parse(
          serializeCustomPermissionSettings({
            read: 'ALLOW',
            write: 'ASK',
            execute: 'DENY',
            dangerous: 'DENY',
            allowedExecutables: [' a ', 'a', '', '  ', 'B', ' A ', 'c'],
          }),
        ), { read: 'ALLOW', write: 'ASK', execute: 'DENY', dangerous: 'DENY', allowedExecutables: ['a', 'B', 'A', 'c'] })
          && same(
            parseCustomPermissionSettings(serializeCustomPermissionSettings(DEFAULT_CUSTOM_PERMISSION_SETTINGS)),
            DEFAULT_CUSTOM_PERMISSION_SETTINGS,
          )
          ? 1
          : 0,
      // An invalid decision is replaced by that field's own default while its valid neighbours are
      // kept, so a serialiser that resets the whole profile cannot pass. A padded or lowercase
      // spelling is invalid too, so trimming or upcasing before the comparison would widen `write`
      // from ASK to ALLOW.
      serializerFallsBackPerField:
        same(JSON.parse(
          serializeCustomPermissionSettings({
            read: 'DENY',
            write: 'NOPE',
            execute: 'ALLOW',
            dangerous: 'x',
            allowedExecutables: [],
          }),
        ), { read: 'DENY', write: 'ASK', execute: 'ALLOW', dangerous: 'DENY', allowedExecutables: [] })
          && same(JSON.parse(
            serializeCustomPermissionSettings({
              ...DEFAULT_CUSTOM_PERMISSION_SETTINGS,
              write: ' ALLOW ',
            }),
          ).write, 'ASK')
          && same(JSON.parse(
            serializeCustomPermissionSettings({
              ...DEFAULT_CUSTOM_PERMISSION_SETTINGS,
              write: 'allow',
            }),
          ).write, 'ASK')
          // `read` and `execute` carry their own fallback literals, which only show up when the
          // stored value is invalid: `read` falls back to ALLOW and `execute` to ASK. The valid
          // neighbours (write ALLOW, dangerous ALLOW) differ from their own defaults, so a
          // whole-profile reset cannot pass either.
          && same(
            JSON.parse(
              serializeCustomPermissionSettings({
                read: 'x',
                write: 'ALLOW',
                execute: 'not-a-decision',
                dangerous: 'ALLOW',
                allowedExecutables: [],
              }),
            ),
            { read: 'ALLOW', write: 'ALLOW', execute: 'ASK', dangerous: 'ALLOW', allowedExecutables: [] },
          )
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
      // The key map is the storage contract: a renamed key silently loses the user's setting, so
      // every one of the 31 names is pinned, not just the count and a sample.
      pinsSettingKeys:
        Object.isFrozen(USER_SETTING_KEYS)
          && same(USER_SETTING_KEYS, {
          customPermissionProfile: 'custom_permission_profile',
          desktopFullBypassAll: 'desktop_full_bypass_all',
          stdioFullBypassAll: 'stdio_full_bypass_all',
          mcpCallTimeoutMs: 'mcp_call_timeout_ms',
          mcpIdleTimeoutMs: 'mcp_idle_timeout_ms',
          processTimeoutMs: 'process_timeout_ms',
          mcpPollWaitSeconds: 'mcp_poll_wait_seconds',
          shellSynchronousWaitSeconds: 'shell_synchronous_wait_seconds',
          capabilityRoots: 'capability_roots',
          pdfProviderPath: 'pdf_provider_path',
          thaiRagProviderPath: 'thai_rag_provider_path',
          lspCommands: 'lsp_commands',
          mcpHttpPort: 'mcp_http_port',
          httpWorkspaceSelection: 'http_workspace_selection_v1',
          preferredWorkspaceGoals: 'preferred_workspace_goals_v1',
          codexToolsEnabled: 'codex_tools_enabled',
          ponytailMode: 'ponytail_mode',
          toolAvailability: 'tool_availability_v1',
          repositoryMergePolicies: 'repository_merge_policies_v1',
          guardedMergeProviderServer: 'guarded_merge_provider_server_v1',
          updateAutoCheck: 'update_auto_check',
          updateCheckOnStartup: 'update_check_on_startup',
          updateIntervalMinutes: 'update_interval_minutes',
          updateAutoDownload: 'update_auto_download',
          closeBehavior: 'close_behavior',
          launchAtStartup: 'launch_at_startup',
          startMinimized: 'start_minimized',
          tunnelAutoReconnect: 'tunnel_auto_reconnect',
          tunnelMaxAutoRestarts: 'tunnel_max_auto_restarts',
          recoveryRetentionDays: 'recovery_retention_days',
          secretSuppressions: 'secret_suppressions_v1',
        })
          ? 1
          : 0,
      // The default profile is a frozen literal with the exact four decisions and no executables; a
      // default that drifts permissive would widen what an unconfigured install may do. The nested
      // list is frozen too, so a caller cannot widen the shared default in place.
      pinsDefaultProfile:
        Object.isFrozen(DEFAULT_CUSTOM_PERMISSION_SETTINGS)
          && Object.isFrozen(DEFAULT_CUSTOM_PERMISSION_SETTINGS.allowedExecutables)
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
        'defaultsMissingSetting',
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
        'dropsBlankRecordKeys',
        'lastNormalizedKeyWins',
        'serializesStringRecord',
        'defaultsPermissionProfile',
        'keepsValidDecisions',
        'fallsBackPerField',
        'ignoresUnknownProfileKeys',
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
