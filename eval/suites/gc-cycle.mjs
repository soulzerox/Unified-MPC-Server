/**
 * One GC cycle (#140, gc-cycle suite).
 *
 * A cycle plans reachability from the live roots, quarantines what is unreachable, and holds a
 * single-owner fence over the only write it makes. The dangerous failures are the permissive
 * ones: planning with a dropped root, writing after the fence moved, quarantining in a dry run,
 * or releasing a fence this pass does not own. Every branch runs through fake ports with an
 * injected clock, so no database and no wall clock leak into the numbers.
 */

import { runGcCycle } from '../../packages/workspace/dist/gc-cycle.js';
import { GcLeaseHeartbeat, GcLeaseLostError } from '../../packages/workspace/dist/gc-lease.js';

export const name = 'gc-cycle';

const NOW = new Date('2026-12-07T00:00:00.000Z');
const TTL = 60_000;
const HALF = TTL / 2;
const OWNER = 'gc-worker';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_JOB = 'c'.repeat(64);
const HASH_PROVIDER = 'd'.repeat(64);
const HASH_PINNED = 'e'.repeat(64);
const HASH_OVERLAY = 'f'.repeat(64);
const KEY_1 = `file:v1:${'1'.repeat(64)}`;
const KEY_2 = `file:v1:${'2'.repeat(64)}`;

const flag = (condition) => (condition ? 1 : 0);

/** The fence port the cycle uses: records every acquire, release and renew. */
function leasePort(mode = 'granted') {
  const state = { acquires: [], releases: [], renews: [] };
  const store = {
    state,
    async acquire(args) {
      state.acquires.push(args);
      if (mode === 'held') {
        return { status: 'denied', reason: 'held', holder: 'other-worker', expiresAt: '2026-12-07T01:00:00.000Z' };
      }
      if (mode === 'corrupt') return { status: 'denied', reason: 'corrupt' };
      return { status: 'granted', ownerId: args.ownerId, generation: 3, token: 'token', expiresAt: '2026-12-07T01:00:00.000Z' };
    },
    async release(args) {
      state.releases.push(args);
      return true;
    },
    async renew(args) {
      state.renews.push(args);
      return mode !== 'lost';
    },
  };
  return store;
}

function artifactPort(referenced = {}, fromManifests = {}) {
  const calls = [];
  return {
    calls,
    async listRepository() {
      return [];
    },
    async artifactKeysReferencedBy(manifestIds, repositoryId, options) {
      calls.push({ manifestIds: [...manifestIds], repositoryId, options });
      const keys = referenced[repositoryId];
      if (keys instanceof Error) throw keys;
      const inherited = manifestIds.flatMap((id) => fromManifests[id] ?? []);
      return [...new Set([...(keys ?? []), ...inherited])];
    },
  };
}

/**
 * Fake canonical stores. `manifests` answers by id, a missing id is served as null so the
 * assembler's fail-closed path is reachable, and the quarantine recorder keeps every write.
 */
function stores(overrides = {}) {
  const reads = { refs: [], pins: [], overlays: [], artifacts: [] };
  const manifests = overrides.manifests ?? {
    m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
    j1: [{ path: 'src/job.ts', contentHash: HASH_JOB }],
    pg1: [{ path: 'src/provider.ts', contentHash: HASH_PROVIDER }],
  };
  const refs = [{ state: { manifestId: 'm1' } }];
  const quarantine = { calls: [], async quarantine(targets, options) { this.calls.push({ targets, options }); } };
  const deps = {
    refs: {
      async list(options) {
        reads.refs.push(options);
        if (overrides.refsError !== undefined) throw overrides.refsError;
        return refs;
      },
    },
    manifests: {
      async get(id) {
        const entries = manifests[id];
        return entries === undefined || entries === null ? null : { entries };
      },
    },
    pins: {
      async pinnedManifestIds(options) {
        reads.pins.push(options);
        return overrides.pinned ?? [];
      },
    },
    overlays: {
      async listIds(options) {
        reads.overlays.push(options);
        return (overrides.overlays ?? []).map((overlay) => overlay.workspaceId);
      },
      async read(workspaceId, options) {
        reads.overlays.push(options);
        const overlay = (overrides.overlays ?? []).find((entry) => entry.workspaceId === workspaceId);
        return overlay === undefined ? null : { baseManifestId: overlay.baseManifestId };
      },
    },
    quarantine,
  };
  const artifacts = overrides.artifacts ?? artifactPort(overrides.referenced, overrides.fromManifests);
  if (overrides.noArtifacts !== true) deps.artifacts = artifacts;
  return { deps, quarantine, artifacts, reads };
}

function input(overrides = {}) {
  return {
    candidates: [HASH_A, HASH_B],
    indexJobManifestIds: [],
    now: NOW,
    graceMs: 1000,
    dryRun: false,
    ...overrides,
  };
}

const CLOCK = () => new Date(NOW.getTime() + 1000);

export async function run() {
  const metrics = {};

  // A dry run is a read-only plan: no fence is taken, nothing is quarantined, and the planned
  // artifact-key set is still reported so a caller can see what a later apply would collect.
  {
    const lease = leasePort();
    const fake = stores({ referenced: { 'repo-a': [KEY_1] } });
    const report = await runGcCycle(fake.deps, input({
      dryRun: true,
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }, { repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    metrics.dryRunTakesNoLease = flag(lease.state.acquires.length === 0 && lease.state.releases.length === 0);
    metrics.dryRunWritesNothing = flag(fake.quarantine.calls.length === 0);
    metrics.dryRunReportsPlannedArtifacts = flag(
      report.status === 'planned'
        && report.quarantined.length === 0
        && report.quarantinedArtifacts.length === 0
        && report.unreachable.length === 1 && report.unreachable[0] === HASH_B
        && report.unreachableArtifacts.length === 1
        && report.unreachableArtifacts[0].repositoryId === 'repo-a'
        && report.unreachableArtifacts[0].artifactKey === KEY_2,
    );
  }

  // Two fences at once are ambiguous ownership: refuse before anything is planned.
  {
    const lease = leasePort();
    const held = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      heldFence: { store: held, ownerId: OWNER, generation: 7, ttlMs: TTL, grantedAt: NOW, clock: CLOCK },
    }));
    metrics.bothLeaseAndHeldFenceRefused = flag(
      report.status === 'refused'
        && report.reason === 'gc cycle refuses both a lease and a held fence'
        && lease.state.acquires.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }

  // A fence another worker holds names the holder and its expiry instead of retrying.
  {
    const lease = leasePort('held');
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.heldRefusalNamesHolderAndExpiry = flag(
      report.status === 'refused'
        && report.reason === 'gc lease held by other-worker until 2026-12-07T01:00:00.000Z'
        && fake.quarantine.calls.length === 0,
    );
  }

  // An unreadable fence is not an absent one: the destructive direction is refused.
  {
    const lease = leasePort('corrupt');
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.corruptFenceRefused = flag(
      report.status === 'refused'
        && report.reason === 'gc lease fence unreadable: refusing to start a mutating cycle'
        && fake.quarantine.calls.length === 0,
    );
  }

  // The lease is released in a finally, so a refusal and a success both hand the fence back.
  {
    const lease = leasePort();
    const fake = stores({ manifests: { m1: null } });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.leaseReleasedInFinallyOnRefusal = flag(
      report.status === 'refused'
        && lease.state.releases.length === 1
        && fake.quarantine.calls.length === 0,
    );
  }
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.leaseReleasedInFinallyOnSuccess = flag(
      report.status === 'planned'
        && lease.state.releases.length === 1
        && fake.quarantine.calls.length === 1,
    );
    metrics.releaseUsesGrantedGeneration = flag(
      lease.state.releases.length === 1
        && lease.state.releases[0].ownerId === OWNER
        && lease.state.releases[0].generation === 3,
    );
  }

  // A caller-held fence is renewed and asserted under the caller's generation, never released.
  {
    const held = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      heldFence: {
        store: held,
        ownerId: OWNER,
        generation: 7,
        ttlMs: TTL,
        grantedAt: NOW,
        clock: () => new Date(NOW.getTime() + HALF),
      },
    }));
    metrics.heldFenceIsRenewedNotReleased = flag(
      report.status === 'planned'
        && held.state.acquires.length === 0
        && held.state.renews.length === 1
        && held.state.renews[0].ownerId === OWNER
        && held.state.renews[0].generation === 7
        && held.state.releases.length === 0
        && fake.quarantine.calls.length === 1,
    );
  }

  // Planning can outlast the window: a fence that moved aborts before the only write.
  {
    const lease = leasePort('lost');
    const fake = stores();
    let error;
    try {
      await runGcCycle(fake.deps, input({
        lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: () => new Date(NOW.getTime() + HALF) },
      }));
    } catch (thrown) {
      error = thrown;
    }
    metrics.fenceAssertedBeforeQuarantine = flag(
      error instanceof GcLeaseLostError
        && lease.state.renews.length >= 1
        && lease.state.renews[0].ownerId === OWNER
        && lease.state.renews[0].generation === 3
        && fake.quarantine.calls.length === 0
        && lease.state.releases.length === 1,
    );
  }

  // Nothing unreachable means nothing to write, so no quarantine call is made.
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_A],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.noTargetsSkipsQuarantine = flag(
      report.status === 'planned'
        && report.unreachable.length === 0
        && report.quarantined.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }

  // Both id spaces go into the one fenced write, content hashes first.
  {
    const lease = leasePort();
    const fake = stores({ referenced: { 'repo-a': [KEY_1] } });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }, { repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    const call = fake.quarantine.calls[0];
    metrics.quarantineGetsHashesThenArtifactKeys = flag(
      report.status === 'planned'
        && fake.quarantine.calls.length === 1
        && call !== undefined
        && call.targets.length === 2
        && call.targets[0] === HASH_B
        && call.targets[1].kind === 'artifact-key'
        && call.targets[1].repositoryId === 'repo-a'
        && call.targets[1].artifactKey === KEY_2
        && call.options.now === NOW
        && call.options.graceMs === 1000
        && report.quarantined.length === 1
        && report.quarantinedArtifacts.length === 1,
    );
  }

  // Every root and artifact read is strict: a tolerant read would silently drop a live root.
  {
    const lease = leasePort();
    const fake = stores({
      referenced: { 'repo-a': [KEY_1] },
      manifests: {
        m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
        o1: [{ path: 'src/overlay.ts', contentHash: HASH_OVERLAY }],
      },
      overlays: [{ workspaceId: 'goal-1', baseManifestId: 'o1' }],
    });
    await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    const allStrict = (options) => options !== undefined && options.strict === true;
    metrics.storeReadsAreStrict = flag(
      fake.reads.refs.every(allStrict)
        && fake.reads.pins.every(allStrict)
        && fake.reads.overlays.length >= 2
        && fake.reads.overlays.every(allStrict)
        && fake.artifacts.calls.length === 1
        && fake.artifacts.calls.every((call) => allStrict(call.options)),
    );
  }

  // Artifact-key planning refuses without evidence instead of declaring every key dead.
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      candidates: [],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    metrics.emptyArtifactEvidenceRefused = flag(
      report.status === 'refused'
        && report.reason === 'no artifact reachability evidence; refusing to plan artifact-key GC'
        && fake.quarantine.calls.length === 0,
    );
  }

  // A refused artifact plan refuses the whole cycle before either id space is written.
  {
    const lease = leasePort();
    const fake = stores({ artifacts: artifactPort({ 'repo-a': new Error('artifact index is unreadable') }) });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    metrics.artifactPlanRefusalRefusesBeforeWrite = flag(
      report.status === 'refused'
        && report.reason === 'artifact index is unreadable'
        && fake.quarantine.calls.length === 0
        && lease.state.releases.length === 1,
    );
  }

  // Artifact candidates without the store to plan them are a wiring bug, not an empty plan.
  {
    const lease = leasePort();
    const fake = stores({ noArtifacts: true });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_2 }],
    }));
    metrics.artifactCandidatesNeedArtifactStore = flag(
      report.status === 'refused'
        && report.reason === 'artifact candidates supplied but no artifact store is wired: refusing to plan artifact-key GC'
        && fake.quarantine.calls.length === 0,
    );
  }

  // A pinned or index-job manifest keeps its artifact keys: dropping either root quarantines live data.
  {
    const lease = leasePort();
    const fake = stores({
      manifests: {
        m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
        p1: [{ path: 'src/pinned.ts', contentHash: 'e'.repeat(64) }],
      },
      pinned: ['p1'],
      fromManifests: { p1: [KEY_1] },
    });
    const report = await runGcCycle(fake.deps, input({
      candidates: [],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }],
    }));
    metrics.pinnedArtifactKeysRetain = flag(
      report.status === 'planned'
        && report.unreachableArtifacts.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }
  {
    const lease = leasePort();
    const fake = stores({ fromManifests: { j1: [KEY_1] } });
    const report = await runGcCycle(fake.deps, input({
      candidates: [],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      indexJobManifestIds: ['j1'],
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }],
    }));
    metrics.indexJobArtifactKeysRetain = flag(
      report.status === 'planned'
        && report.unreachableArtifacts.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }

  // Pinned and Goal-overlay-base manifests are content roots too (#210): either dropped root
  // would quarantine artifacts a pin or a Goal still references.
  {
    const lease = leasePort();
    const fake = stores({
      manifests: {
        m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
        p1: [{ path: 'src/pinned.ts', contentHash: HASH_PINNED }],
      },
      pinned: ['p1'],
    });
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_PINNED],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.pinnedContentHashRetains = flag(
      report.status === 'planned'
        && report.reachable.length === 1 && report.reachable[0] === HASH_PINNED,
    );
  }
  {
    const lease = leasePort();
    const fake = stores({
      manifests: {
        m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
        o1: [{ path: 'src/overlay.ts', contentHash: HASH_OVERLAY }],
      },
      overlays: [{ workspaceId: 'goal-1', baseManifestId: 'o1' }],
    });
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_OVERLAY],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.overlayBaseContentHashRetains = flag(
      report.status === 'planned'
        && report.reachable.length === 1 && report.reachable[0] === HASH_OVERLAY,
    );
  }
  {
    const lease = leasePort();
    const fake = stores({
      manifests: {
        m1: [{ path: 'src/a.ts', contentHash: HASH_A }],
        o1: [{ path: 'src/overlay.ts', contentHash: HASH_OVERLAY }],
      },
      overlays: [{ workspaceId: 'goal-1', baseManifestId: 'o1' }],
      fromManifests: { o1: [KEY_1] },
    });
    const report = await runGcCycle(fake.deps, input({
      candidates: [],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }],
    }));
    metrics.overlayBaseArtifactKeysRetain = flag(
      report.status === 'planned'
        && report.unreachableArtifacts.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }

  {
    const lease = leasePort();
    const fake = stores({ fromManifests: { pg1: [KEY_1] } });
    const report = await runGcCycle(fake.deps, input({
      candidates: [],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      providerGenerationManifestIds: ['pg1'],
      artifactCandidates: [{ repositoryId: 'repo-a', artifactKey: KEY_1 }],
    }));
    metrics.providerGenerationArtifactKeysRetain = flag(
      report.status === 'planned'
        && report.unreachableArtifacts.length === 0
        && fake.quarantine.calls.length === 0,
    );
  }

  // Reachability evidence is per repository: the same key can be live in one and dead in another.
  {
    const lease = leasePort();
    const fake = stores({ referenced: { 'repo-a': [KEY_1], 'repo-b': [KEY_2] } });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [
        { repositoryId: 'repo-a', artifactKey: KEY_1 },
        { repositoryId: 'repo-a', artifactKey: KEY_2 },
        { repositoryId: 'repo-b', artifactKey: KEY_1 },
        { repositoryId: 'repo-b', artifactKey: KEY_2 },
      ],
    }));
    metrics.artifactKeysScopedPerRepository = flag(
      report.status === 'planned'
        && fake.artifacts.calls.length === 2
        && fake.artifacts.calls[0].repositoryId === 'repo-a'
        && fake.artifacts.calls[1].repositoryId === 'repo-b'
        && report.unreachableArtifacts.length === 2
        && report.unreachableArtifacts[0].repositoryId === 'repo-a'
        && report.unreachableArtifacts[0].artifactKey === KEY_2
        && report.unreachableArtifacts[1].repositoryId === 'repo-b'
        && report.unreachableArtifacts[1].artifactKey === KEY_1,
    );
  }

  // The planned list is ordered so a report is stable whatever order candidates arrived in.
  {
    const lease = leasePort();
    const fake = stores({ referenced: { 'repo-a': [KEY_1], 'repo-b': [KEY_2] } });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
      artifactCandidates: [
        { repositoryId: 'repo-b', artifactKey: KEY_1 },
        { repositoryId: 'repo-a', artifactKey: KEY_2 },
      ],
    }));
    metrics.unreachableArtifactsSorted = flag(
      report.status === 'planned'
        && report.unreachableArtifacts.map((entry) => `${entry.repositoryId}/${entry.artifactKey}`).join(',')
          === `repo-a/${KEY_2},repo-b/${KEY_1}`,
    );
  }

  // An unreadable root store refuses with its own reason instead of planning a smaller set.
  {
    const lease = leasePort();
    const fake = stores({ refsError: new Error('ref refs/heads/main is unreadable') });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.rootsFailureKeepsMessage = flag(
      report.status === 'refused'
        && report.reason === 'ref refs/heads/main is unreadable'
        && fake.quarantine.calls.length === 0,
    );
  }

  // A root manifest missing on disk would silently drop a root, so the whole cycle refuses.
  {
    const lease = leasePort();
    const fake = stores({ manifests: { m1: null } });
    const report = await runGcCycle(fake.deps, input({
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.missingRootManifestRefused = flag(
      report.status === 'refused'
        && report.reason === 'refusing to assemble GC roots: missing manifests on disk: m1'
        && fake.quarantine.calls.length === 0,
    );
  }

  // Candidates are compared case-insensitively and reported lowercased.
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_A.toUpperCase(), HASH_B.toUpperCase()],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.reachableSplitAndLowercased = flag(
      report.status === 'planned'
        && report.reachable.length === 1 && report.reachable[0] === HASH_A
        && report.unreachable.length === 1 && report.unreachable[0] === HASH_B,
    );
  }

  // Index-job and provider-generation manifests are roots too: dropping either deletes live data.
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_JOB],
      indexJobManifestIds: ['j1'],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.indexJobRootsRetain = flag(
      report.status === 'planned'
        && report.reachable.length === 1 && report.reachable[0] === HASH_JOB
        && report.unreachable.length === 0,
    );
  }
  {
    const lease = leasePort();
    const fake = stores();
    const report = await runGcCycle(fake.deps, input({
      candidates: [HASH_PROVIDER],
      providerGenerationManifestIds: ['pg1'],
      lease: { store: lease, ownerId: OWNER, ttlMs: TTL, clock: CLOCK },
    }));
    metrics.providerGenerationRootsRetain = flag(
      report.status === 'planned'
        && report.reachable.length === 1 && report.reachable[0] === HASH_PROVIDER
        && report.unreachable.length === 0,
    );
  }

  // The heartbeat renews on destructive units of work, not on a timer: not early, at half a
  // window, only once per window, and never silently after the record moved.
  {
    const lease = leasePort();
    const heartbeat = new GcLeaseHeartbeat({
      store: lease,
      ownerId: OWNER,
      generation: 3,
      ttlMs: TTL,
      grantedAt: NOW,
      clock: () => new Date(NOW.getTime() + 1000),
    });
    const early = await heartbeat.ensure();
    metrics.heartbeatSkipsEarlyRenewal = flag(early === true && lease.state.renews.length === 0);
  }
  {
    const lease = leasePort();
    const heartbeat = new GcLeaseHeartbeat({
      store: lease,
      ownerId: OWNER,
      generation: 3,
      ttlMs: TTL,
      grantedAt: NOW,
      clock: () => new Date(NOW.getTime() + HALF),
    });
    const renewed = await heartbeat.ensure();
    const again = await heartbeat.ensure();
    metrics.heartbeatRenewsAtHalfWindow = flag(
      renewed === true
        && lease.state.renews.length === 1
        && lease.state.renews[0].ownerId === OWNER
        && lease.state.renews[0].generation === 3
        && lease.state.renews[0].ttlMs === TTL
        && lease.state.renews[0].now.getTime() === NOW.getTime() + HALF,
    );
    metrics.heartbeatSkipsSecondRenewalInWindow = flag(again === true && lease.state.renews.length === 1);
  }
  {
    const lease = leasePort('lost');
    const heartbeat = new GcLeaseHeartbeat({
      store: lease,
      ownerId: OWNER,
      generation: 3,
      ttlMs: TTL,
      grantedAt: NOW,
      clock: () => new Date(NOW.getTime() + HALF),
    });
    const kept = await heartbeat.ensure();
    let error;
    try {
      await heartbeat.assert();
    } catch (thrown) {
      error = thrown;
    }
    metrics.heartbeatLostFenceThrows = flag(
      kept === false && error instanceof GcLeaseLostError && error.name === 'GcLeaseLostError',
    );
  }

  return {
    metrics,
    direction: Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'higher'])),
  };
}
