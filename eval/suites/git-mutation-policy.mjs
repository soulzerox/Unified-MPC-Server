/**
 * Git mutation policy (#140 git-mutation-policy suite).
 *
 * `git-mutation-policy.ts` is the shared contract between the MCP gateway and the Git backend: it
 * decides whether an invocation is provably read-only, which subcommands an agent may run at all,
 * and which pushes, config writes and recovery-destroying operations are refused. Every wrong answer
 * is a destructive operation the caller believed was safe, so each rule is pinned twice — the
 * allowed neighbour and the refused one — and a refusal is asserted by the reason it gives, not by
 * "something was returned". Asserting only truthiness would let a rule that refuses everything, or
 * one that refuses for the wrong reason, pass.
 */

import {
  isProvablyReadOnlyGitInvocation,
  parseGitInvocation,
  parseGitPushArguments,
  prohibitedAgentGitInvocationReason,
  prohibitedDefaultBranchPushReason,
  prohibitedGitConfigMutationReason,
  prohibitedGitPushConfigOverrideReason,
  prohibitedGitPushGlobalOptionReason,
  prohibitedGitSubcommandReason,
} from '../../packages/shared/dist/index.js';

export const name = 'git-mutation-policy';

const allows = (reason) => reason === undefined;
const refused = (reason) => typeof reason === 'string' && reason.length > 0;
/** Asserts the refusal says why, so a rule that refuses for an unrelated reason is still caught. */
const refusesWith = (reason, pattern) => refused(reason) && pattern.test(reason);
const readOnly = isProvablyReadOnlyGitInvocation;

export async function run() {
  const parsed = {
    afterValueOption: parseGitInvocation(['-c', 'a=b', 'push', 'origin', 'dev']),
    attachedScope: parseGitInvocation(['-C', '/tmp/repo', 'status']),
    detachedScope: parseGitInvocation(['-C', '/tmp/repo']),
    attachedGitDir: parseGitInvocation(['--git-dir=/repo/.git', 'log']),
    valueGlobalOption: parseGitInvocation(['--namespace', 'ns', 'push']),
    terminator: parseGitInvocation(['--', 'push', 'x']),
    onlyTerminator: parseGitInvocation(['--']),
    // After `--` the next token is a path, even when it is spelled like a global option.
    terminatorPath: parseGitInvocation(['--', '-C']),
    noSubcommand: parseGitInvocation(['-c', 'a=b']),
  };

  const pushes = {
    upstream: parseGitPushArguments(['-u', 'origin', 'dev:dev']),
    pushOptionValue: parseGitPushArguments(['--push-option', 'ci.skip', 'origin', 'dev']),
    pushOptionAttached: parseGitPushArguments(['--push-option=ci.skip', 'origin', 'dev']),
    missingValue: parseGitPushArguments(['--repo']),
    repoAlone: parseGitPushArguments(['--repo', 'https://example.invalid/r.git', 'feat']),
    repoWithPositional: parseGitPushArguments(['origin', '--repo', 'other', 'feat']),
    unknownOption: parseGitPushArguments(['--nope', 'origin', 'dev']),
    terminator: parseGitPushArguments(['origin', '--', 'dev']),
  };

  return {
    metrics: {
      // ---- read-only proof ---------------------------------------------------------------------
      // Read subcommands are proved read-only without running them.
      provesReadOnlySubcommands:
        readOnly(['status']) && readOnly(['log', '--oneline']) && readOnly(['rev-parse', 'HEAD']) ? 1 : 0,
      // And a mutation is never "proved" read-only.
      refusesMutationAsReadOnly:
        readOnly(['push']) || readOnly(['reset', '--hard']) || readOnly(['clean', '-xfd']) || readOnly(['commit', '-m', 'x']) ? 0 : 1,
      // An empty argument list proves nothing.
      refusesEmptyAsReadOnly: readOnly([]) ? 0 : 1,
      // A bare `--help`/`--version` is read-only; any other leading option is not, because a global
      // option can redirect the working tree or inject an alias.
      treatsBareHelpAsReadOnly: readOnly(['--help']) && readOnly(['--version']) && !readOnly(['-p']) ? 1 : 0,
      // A broad pathspec turns an otherwise read-only subcommand into an unbounded read.
      refusesBroadPathspecMagic:
        !readOnly(['diff', ':']) && !readOnly(['status', '*.ts']) && !readOnly(['log', ':(glob)**/*.ts']) ? 1 : 0,
      // `branch` is read-only only for the listing shapes; the mutating shapes are excluded by the
      // same function, so the exemption cannot be widened without failing here.
      distinguishesBranchListingFromMutation:
        readOnly(['branch', '-a'])
          && readOnly(['branch', '--show-current'])
          && readOnly(['branch', '--list', 'feat'])
          && !readOnly(['branch', '-D', 'feat'])
          && !readOnly(['branch', '--set-upstream-to=origin/main'])
          && !readOnly(['branch', '-m', 'old', 'new'])
          // A bare positional creates a branch, which is the shape the listing exemption must not
          // swallow: it carries no delete or force flag for the earlier guards to catch.
          && !readOnly(['branch', 'feat-new'])
          ? 1
          : 0,
      // `config` reads are read-only; a bare key query is not treated as one (only an explicit read
      // flag proves it), and a write is not read-only at all.
      distinguishesConfigReadFromWrite:
        readOnly(['config', '--get', 'user.name'])
          && !readOnly(['config', 'user.name'])
          && !readOnly(['config', 'core.sshCommand=evil'])
          ? 1
          : 0,
      // `remote` is read-only for listing and URL lookups only.
      distinguishesRemoteReadFromWrite:
        readOnly(['remote'])
          && readOnly(['remote', '-v'])
          && readOnly(['remote', 'get-url', 'origin'])
          && !readOnly(['remote', 'add', 'x', 'y'])
          && !readOnly(['remote', 'prune'])
          ? 1
          : 0,
      // Recovery history is deleted by `stash drop|clear|pop`, not by `stash list|show`.
      distinguishesStashReadFromDelete:
        readOnly(['stash', 'list']) && readOnly(['stash', 'show']) && !readOnly(['stash', 'drop']) ? 1 : 0,
      // `symbolic-ref` reads one ref; `-m` rewrites it.
      distinguishesSymbolicRefReadFromWrite:
        readOnly(['symbolic-ref', 'HEAD'])
          && readOnly(['symbolic-ref', '--short', 'HEAD'])
          && !readOnly(['symbolic-ref', '-m', 'new-target', 'HEAD'])
          // Two positionals write the ref, and neither is an option the quiet filter removes.
          && !readOnly(['symbolic-ref', 'HEAD', 'refs/heads/other'])
          ? 1
          : 0,
      // `tag` with no argument lists, `-l` lists; `-d` deletes.
      distinguishesTagListFromDelete:
        readOnly(['tag']) && readOnly(['tag', '-l']) && !readOnly(['tag', '-d', 'v1']) ? 1 : 0,
      // `reflog show` reads, `reflog expire` deletes recovery history.
      distinguishesReflogReadFromExpire:
        readOnly(['reflog', 'show']) && readOnly(['reflog']) && !readOnly(['reflog', 'expire']) ? 1 : 0,
      // An unlisted subcommand is not read-only by default.
      refusesUnknownSubcommandAsReadOnly: readOnly(['frobnicate']) ? 0 : 1,

      // ---- invocation parsing ------------------------------------------------------------------
      // Global options with values are skipped to reach the real subcommand, and the arguments after
      // it are preserved in order.
      findsSubcommandAfterGlobalOptions:
        parsed.afterValueOption.subcommand === 'push'
          && parsed.afterValueOption.subcommandArgs.join(',') === 'origin,dev'
          && parsed.valueGlobalOption.subcommand === 'push'
          ? 1
          : 0,
      // Scope-changing options are reported, and the subcommand is still found through the value.
      reportsScopeChangingOption:
        parsed.attachedScope.subcommand === 'status'
          && parsed.attachedScope.scopeChangingOption === '-C'
          && parsed.attachedGitDir.subcommand === 'log'
          && parsed.attachedGitDir.scopeChangingOption === '--git-dir'
          ? 1
          : 0,
      // A `-C` with no value consumes nothing and yields no subcommand rather than a wrong one.
      reportsMissingScopeValue:
        parsed.detachedScope.subcommand === undefined && parsed.noSubcommand.subcommand === undefined ? 1 : 0,
      // `--` ends the option list; the next token is the subcommand. And it ends it for options too:
      // a `-C` after `--` is a path named `-C`, not a scope change, so it must not be swallowed.
      honoursTerminator:
        parsed.terminator.subcommand === 'push'
          && parsed.terminator.subcommandArgs.join(',') === 'x'
          && parsed.onlyTerminator.subcommand === undefined
          && parsed.terminatorPath.subcommand === '-c'
          && parsed.terminatorPath.subcommandArgs.length === 0
          ? 1
          : 0,

      // ---- subcommand allowlist ----------------------------------------------------------------
      // The layer refuses an empty invocation and an alias-shaped subcommand, each with its own
      // reason, and allows the allowlisted mutation it is not responsible for.
      refusesEmptySubcommandInvocation:
        refusesWith(prohibitedGitSubcommandReason(['-c', 'a=b']), /no explicit subcommand/) ? 1 : 0,
      refusesUnlistedSubcommand:
        refusesWith(prohibitedGitSubcommandReason(['nope']), /not on the explicit agent allowlist/) ? 1 : 0,
      allowsAllowlistedSubcommand:
        allows(prohibitedGitSubcommandReason(['push', 'origin', 'feat']))
          && allows(prohibitedGitSubcommandReason(['-C', '/repo', 'commit', '-m', 'x']))
          ? 1
          : 0,

      // ---- push: invocation-local config -------------------------------------------------------
      // Every spelling of an invocation-local config override is refused, because it can redirect the
      // push target the guarded check validated.
      refusesPushConfigOverrideSpellings:
        refusesWith(prohibitedGitPushConfigOverrideReason(['-c', 'k=v', 'origin', 'feat']), /invocation-local config overrides/)
          && refusesWith(prohibitedGitPushConfigOverrideReason(['-ck=v', 'origin', 'feat']), /invocation-local config overrides/)
          && refusesWith(prohibitedGitPushConfigOverrideReason(['--config-env', 'K=V', 'origin', 'feat']), /invocation-local config overrides/)
          && refusesWith(prohibitedGitPushConfigOverrideReason(['--config-env=K=V', 'origin', 'feat']), /invocation-local config overrides/)
          ? 1
          : 0,
      // A dangling `-c` is its own refusal, not the generic one.
      reportsMissingPushConfigValue:
        refusesWith(prohibitedGitPushConfigOverrideReason(['-c']), /missing its value/) ? 1 : 0,
      // The scan stops at the first positional argument, so a later `-c` is a refspec, not an option.
      stopsPushConfigScanAtPositional:
        allows(prohibitedGitPushConfigOverrideReason(['origin', '-c', 'k=v'])) ? 1 : 0,

      // ---- push: executable path ---------------------------------------------------------------
      refusesPushExecutablePathOverride:
        refusesWith(prohibitedGitPushGlobalOptionReason(['--exec-path', '/x', 'origin', 'feat']), /override the Git executable path/)
          && refusesWith(prohibitedGitPushGlobalOptionReason(['--exec-path=/x', 'origin', 'feat']), /override the Git executable path/)
          ? 1
          : 0,
      // And it stops at `--` and at the first positional argument, so a harmless push is allowed.
      allowsOrdinaryPushGlobalScan:
        allows(prohibitedGitPushGlobalOptionReason(['origin', 'feat']))
          && allows(prohibitedGitPushGlobalOptionReason(['--', '--exec-path']))
          ? 1
          : 0,

      // ---- git config mutation ----------------------------------------------------------------
      // Every key that can install an executable helper is refused, in a mix of cases.
      refusesExecutableConfigKeys:
        refusesWith(prohibitedGitConfigMutationReason(['config', 'core.sshCommand=evil']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'CORE.SSHCOMMAND=evil']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'credential.helper=!evil']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'credential.https://x.helper=!evil']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'gpg.program=x']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'protocol.allow=always']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'protocol.file.allow=always']), /executable transport or credential helpers/)
          && refusesWith(prohibitedGitConfigMutationReason(['config', 'remote.origin.uploadpack=!evil']), /executable transport or credential helpers/)
          ? 1
          : 0,
      // A read-only query still mentions the key; it is exempt because nothing is being installed.
      exemptsReadOnlyConfigQueries:
        allows(prohibitedGitConfigMutationReason(['config', '--get', 'core.sshCommand']))
          && allows(prohibitedGitConfigMutationReason(['config', '-l']))
          && allows(prohibitedGitConfigMutationReason(['config', '--show-origin', 'core.sshCommand']))
          ? 1
          : 0,
      // A harmless key is not refused, so the rule is about the key and not about `config` itself.
      allowsHarmlessConfigKey:
        allows(prohibitedGitConfigMutationReason(['config', 'user.name=Eval'])) ? 1 : 0,
      // And the rule only speaks for `config`.
      ignoresNonConfigSubcommand:
        allows(prohibitedGitConfigMutationReason(['push', 'core.sshCommand=evil'])) ? 1 : 0,

      // ---- push: default branch and transport -------------------------------------------------
      allowsFeatureBranchPush: allows(prohibitedDefaultBranchPushReason(['origin', 'feat/x'], 'main')) ? 1 : 0,
      // The configured default branch is refused in every spelling that resolves to it.
      refusesDefaultBranchDestinations:
        refusesWith(prohibitedDefaultBranchPushReason(['origin', 'main'], 'main'), /push to main is blocked/)
          && refusesWith(prohibitedDefaultBranchPushReason(['origin', 'refs/heads/Main'], 'main'), /push to main is blocked/)
          && refusesWith(prohibitedDefaultBranchPushReason(['origin', 'HEAD:main'], 'main'), /push to main is blocked/)
          && refusesWith(prohibitedDefaultBranchPushReason(['origin', 'Main'], ' main '), /push to main is blocked/)
          ? 1
          : 0,
      // An implicit push has no checked destination at all.
      refusesImplicitPushDestination:
        refusesWith(prohibitedDefaultBranchPushReason(['origin'], 'main'), /must name an explicit remote and non-default destination/)
          && refusesWith(prohibitedDefaultBranchPushReason([], 'main'), /must name an explicit remote and non-default destination/)
          ? 1
          : 0,
      // `--all` can update the default branch under a feature-shaped refspec.
      refusesAllBranchesPush:
        refusesWith(prohibitedDefaultBranchPushReason(['--all', 'origin'], 'main'), /--all can update the default branch/) ? 1 : 0,
      // A wildcard refspec is blocked by shape rather than by destination.
      refusesWildcardRefspec:
        refusesWith(prohibitedDefaultBranchPushReason(['origin', 'refs/heads/*:refs/heads/*'], 'main'), /wildcard refspecs/)
          && refusesWith(prohibitedDefaultBranchPushReason(['origin', 'feat?'], 'main'), /wildcard refspecs/)
          ? 1
          : 0,
      // Transport options that run something else are refused before the destination is even read.
      refusesPushTransportOptions:
        refusesWith(prohibitedDefaultBranchPushReason(['--receive-pack=evil', 'origin', 'feat'], 'main'), /cannot use --receive-pack=evil/)
          && refusesWith(prohibitedDefaultBranchPushReason(['--exec=evil', 'origin', 'feat'], 'main'), /cannot use --exec=evil/)
          && refusesWith(prohibitedDefaultBranchPushReason(['--signed=evil', 'origin', 'feat'], 'main'), /cannot use --signed=evil/)
          && refusesWith(prohibitedDefaultBranchPushReason(['--recurse-submodules=yes', 'origin', 'feat'], 'main'), /nested submodule pushes/)
          ? 1
          : 0,
      // Naming two repositories would validate one and push to the other.
      refusesRepoWithPositionalRemote:
        refusesWith(prohibitedDefaultBranchPushReason(['origin', '--repo', 'other', 'feat'], 'main'), /name exactly one repository/)
          ? 1
          : 0,
      // An unknown option is refused by name, not silently dropped.
      refusesUnknownPushOption:
        refusesWith(prohibitedDefaultBranchPushReason(['--nope', 'origin', 'feat'], 'main'), /--nope is not on the explicit allowlist/)
          ? 1
          : 0,
      // `HEAD` and an empty destination are not explicit branches.
      refusesNonBranchDestinations:
        refusesWith(prohibitedDefaultBranchPushReason(['origin', 'HEAD'], 'main'), /explicit non-default destination branch/)
          && refusesWith(prohibitedDefaultBranchPushReason(['origin', 'feat/x:'], 'main'), /explicit non-default destination branch/)
          ? 1
          : 0,

      // ---- push parsing ------------------------------------------------------------------------
      // The remote is the first positional, the rest are refspecs, and options with values are
      // consumed rather than mistaken for either.
      parsesRemoteAndRefspecs:
        pushes.upstream.remote === 'origin'
          && pushes.upstream.refspecs.join(',') === 'dev:dev'
          && pushes.pushOptionValue.remote === 'origin'
          && pushes.pushOptionValue.refspecs.join(',') === 'dev'
          && pushes.pushOptionAttached.refspecs.join(',') === 'dev'
          ? 1
          : 0,
      // `--repo` supplies the repository only when no positional does; with a positional refspec it
      // is refused rather than resolved, because Git would prefer the positional.
      parsesRepoAsRepository:
        pushes.repoAlone.invalidOption === '--repo'
          && pushes.repoAlone.refspecs.length === 0
          && pushes.repoWithPositional.invalidOption === '--repo'
          && pushes.repoWithPositional.refspecs.length === 0
          ? 1
          : 0,
      // A missing option value and an unlisted option are both reported as the invalid option.
      reportsInvalidPushOption:
        pushes.missingValue.invalidOption === '--repo'
          && pushes.unknownOption.invalidOption === '--nope'
          && pushes.missingValue.refspecs.length === 0
          ? 1
          : 0,
      // `--` makes the following token positional even when it looks like an option.
      honoursPushTerminator: pushes.terminator.refspecs.join(',') === 'dev' ? 1 : 0,

      // ---- agent invocation policy -------------------------------------------------------------
      // A leading global option is refused because it can move the working tree; the two inert
      // options are the only exceptions, and an empty invocation is refused.
      refusesLeadingGlobalOptions:
        refusesWith(prohibitedAgentGitInvocationReason(['--git-dir=/x', 'status']), /global options can override the scoped working tree/)
          && allows(prohibitedAgentGitInvocationReason(['--help']))
          && allows(prohibitedAgentGitInvocationReason(['--version']))
          && refusesWith(prohibitedAgentGitInvocationReason([]), /no explicit subcommand/)
          ? 1
          : 0,
      // `checkout` is ambiguous by default and refused, while the explicit branch-creating and
      // detaching forms are allowed.
      delegatesCheckoutAmbiguity:
        refusesWith(prohibitedAgentGitInvocationReason(['checkout', 'src/a.ts']), /ambiguous between a ref and a working-tree path/)
          && allows(prohibitedAgentGitInvocationReason(['checkout', '-b', 'feat']))
          && allows(prohibitedAgentGitInvocationReason(['checkout', '--detach', 'HEAD']))
          && refusesWith(prohibitedAgentGitInvocationReason(['checkout', '--', 'src/a.ts']), /overwrite paths/)
          && refusesWith(prohibitedAgentGitInvocationReason(['checkout', '-B', 'feat']), /overwrite paths/)
          ? 1
          : 0,
      // Recovery-destroying families are each named by their own reason.
      refusesRecoveryDestruction:
        refusesWith(prohibitedAgentGitInvocationReason(['stash', 'drop']), /deletes recovery history/)
          && refusesWith(prohibitedAgentGitInvocationReason(['reflog', 'expire']), /not on the explicit agent allowlist/)
          && refusesWith(prohibitedAgentGitInvocationReason(['branch', '-d', 'feat']), /deletes or force-moves a branch/)
          && refusesWith(prohibitedAgentGitInvocationReason(['tag', '-d', 'v1']), /deletes or force-replaces a tag/)
          && refusesWith(prohibitedAgentGitInvocationReason(['worktree', 'remove', '/x']), /removes worktree state/)
          && refusesWith(prohibitedAgentGitInvocationReason(['remote', 'prune']), /deletes configuration or remote-tracking refs/)
          && refusesWith(prohibitedAgentGitInvocationReason(['fetch', '--prune']), /pruning deletes remote-tracking refs/)
          && refusesWith(prohibitedAgentGitInvocationReason(['gc']), /permanently prune/)
          && refusesWith(prohibitedAgentGitInvocationReason(['mv', '-f', 'a', 'b']), /replace an existing path/)
          && refusesWith(prohibitedAgentGitInvocationReason(['switch', '-C', 'feat']), /discard changes or force-reset/)
          ? 1
          : 0,
      // The safe neighbours of those families stay allowed, so a rule that refuses the whole family
      // fails here.
      allowsSafeNeighbours:
        allows(prohibitedAgentGitInvocationReason(['stash', 'list']))
          && allows(prohibitedAgentGitInvocationReason(['worktree', 'add', '/x', '-b', 'y']))
          && allows(prohibitedAgentGitInvocationReason(['fetch', 'origin']))
          && allows(prohibitedAgentGitInvocationReason(['branch', '--show-current']))
          ? 1
          : 0,
      // A destructive push is refused as destructive, and an ordinary one is delegated to the
      // default-branch rule with the configured branch.
      refusesDestructivePushFirst:
        refusesWith(prohibitedAgentGitInvocationReason(['push', '--force', 'origin', 'feat']), /deletes or force-rewrites remote refs/)
          && refusesWith(prohibitedAgentGitInvocationReason(['push', 'origin', ':feat']), /deletes or force-rewrites remote refs/)
          ? 1
          : 0,
      // The configured default branch reaches the delegated rule, and a feature branch passes it.
      honoursConfiguredDefaultBranch:
        refusesWith(prohibitedAgentGitInvocationReason(['push', 'origin', 'main'], { defaultBranch: 'main' }), /push to main is blocked/)
          && allows(prohibitedAgentGitInvocationReason(['push', 'origin', 'feat/x'], { defaultBranch: 'main' }))
          ? 1
          : 0,
    },
    direction: Object.fromEntries(
      [
        'provesReadOnlySubcommands',
        'refusesMutationAsReadOnly',
        'refusesEmptyAsReadOnly',
        'treatsBareHelpAsReadOnly',
        'refusesBroadPathspecMagic',
        'distinguishesBranchListingFromMutation',
        'distinguishesConfigReadFromWrite',
        'distinguishesRemoteReadFromWrite',
        'distinguishesStashReadFromDelete',
        'distinguishesSymbolicRefReadFromWrite',
        'distinguishesTagListFromDelete',
        'distinguishesReflogReadFromExpire',
        'refusesUnknownSubcommandAsReadOnly',
        'findsSubcommandAfterGlobalOptions',
        'reportsScopeChangingOption',
        'reportsMissingScopeValue',
        'honoursTerminator',
        'refusesEmptySubcommandInvocation',
        'refusesUnlistedSubcommand',
        'allowsAllowlistedSubcommand',
        'refusesPushConfigOverrideSpellings',
        'reportsMissingPushConfigValue',
        'stopsPushConfigScanAtPositional',
        'refusesPushExecutablePathOverride',
        'allowsOrdinaryPushGlobalScan',
        'refusesExecutableConfigKeys',
        'exemptsReadOnlyConfigQueries',
        'allowsHarmlessConfigKey',
        'ignoresNonConfigSubcommand',
        'allowsFeatureBranchPush',
        'refusesDefaultBranchDestinations',
        'refusesImplicitPushDestination',
        'refusesAllBranchesPush',
        'refusesWildcardRefspec',
        'refusesPushTransportOptions',
        'refusesRepoWithPositionalRemote',
        'refusesUnknownPushOption',
        'refusesNonBranchDestinations',
        'parsesRemoteAndRefspecs',
        'parsesRepoAsRepository',
        'reportsInvalidPushOption',
        'honoursPushTerminator',
        'refusesLeadingGlobalOptions',
        'delegatesCheckoutAmbiguity',
        'refusesRecoveryDestruction',
        'allowsSafeNeighbours',
        'refusesDestructivePushFirst',
        'honoursConfiguredDefaultBranch',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
