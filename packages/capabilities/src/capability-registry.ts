import {
  appError,
  containsControlCharacters,
  containsUnpairedSurrogate,
  createTraceSpanId,
  err,
  isTraceId,
  MAX_TRACE_CONTEXT_FIELD_LENGTH,
  ok,
  sanitizeTraceAttributes,
  truncateTraceString,
  type Result,
  type TraceAttributeValue,
  type TraceContext,
  type TraceProjection,
} from '@unified-mpc/domain';

import type { CapabilityLifecyclePort, EvictionCandidate } from './capability-supervisor.js';

/**
 * Phase 1 of the on-demand capability runtime (#133): the manifest contract and
 * the in-process lifecycle registry.
 *
 * #133 has three separable problems — a manifest (what a capability is and what
 * it costs), a lifecycle registry (the states, leases and generation fence), and
 * a worker supervisor with pressure signal. This module implements the first two.
 * Nothing here spawns, kills or measures a process: an `in-process` capability
 * still earns lease accounting and warm-idle reclamation, which is enough to
 * declare a gate check on-demand (#142) with a fake clock and no child processes.
 *
 * The rules the registry refuses are the point, so they are stated once here and
 * tested in `capability-registry.test.ts`:
 *
 * - a transition that is not in the table is refused, not coerced;
 * - `acquire` never resurrects `STOPPING` or `FAILED`;
 * - `STOPPING -> COLD` is written only after the `stop` hook confirms the worker
 *   is gone; a hook that reports `err` or rejects leaves the record `FAILED`;
 * - `leaseCount` never goes negative and a double release is an error;
 * - while a lease is held the capability cannot enter `STOPPING`, even when its
 *   idle TTL has already elapsed;
 * - `recyclable: false` keeps a capability resident for the process lifetime;
 * - a fenced capability may be ended by a stale generation, never written by it.
 */

export type CapabilityRuntimeKind = 'in-process' | 'native-worker' | 'external-process';

/**
 * `always` starts at registration, `on-demand` waits for its first acquire, and
 * `burst` starts like `on-demand` but tells phase 2 to exit after its work
 * instead of going warm.
 */
export type CapabilityActivation = 'always' | 'on-demand' | 'burst';

/** Advisory until phase 3 has a pressure signal to weigh it against. */
export type CapabilityCostClass = 'small' | 'medium' | 'large';

export type CapabilityState =
  | 'REGISTERED'
  | 'COLD'
  | 'STARTING'
  | 'ACTIVE'
  | 'WARM_IDLE'
  | 'STOPPING'
  | 'FAILED';

export interface CapabilityManifest {
  readonly id: string;
  readonly version: number;
  readonly provides: readonly string[];
  readonly requires: readonly string[];
  readonly externalRequires: readonly string[];
  readonly runtimeKind: CapabilityRuntimeKind;
  readonly activation: CapabilityActivation;
  readonly costClass: CapabilityCostClass;
  /** Warm-idle lifetime. `0` stops on the last release with no idle window. */
  readonly idleTtlMs: number;
  readonly startupTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly recyclable: boolean;
  readonly generationFenced: boolean;
  readonly healthProbe?: string;
}

/**
 * What a caller declares. Everything but `id` and `provides` has a documented
 * default, so a manifest says what it means and stays quiet about the rest.
 */
export interface CapabilityManifestInput {
  readonly id: string;
  readonly provides: readonly string[];
  readonly version?: number;
  readonly requires?: readonly string[];
  readonly externalRequires?: readonly string[];
  readonly runtimeKind?: CapabilityRuntimeKind;
  readonly activation?: CapabilityActivation;
  readonly costClass?: CapabilityCostClass;
  readonly idleTtlMs?: number;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly recyclable?: boolean;
  readonly generationFenced?: boolean;
  readonly healthProbe?: string;
}

export interface CapabilityTransition {
  readonly id: string;
  readonly from: CapabilityState;
  readonly to: CapabilityState;
  readonly reason: string;
  readonly at: number;
  /** Bounded OTel trace id of the call that caused this transition (#136). */
  readonly traceId?: string;
}

/** Optional bounded trace correlation for lifecycle calls (#136). */
export interface CapabilityLifecycleOptions {
  readonly traceId?: string;
}

export interface CapabilityHealth {
  readonly id: string;
  readonly state: CapabilityState;
  readonly leaseCount: number;
  readonly highestGeneration?: number;
  /**
   * The stop a `reclaim` asked for while a lease was held. A caller that can end
   * that lease reads this to know the request is waiting on it; the state itself
   * stays `ACTIVE` until the last release.
   */
  readonly pendingStop?: string;
  /**
   * Why the last stop attempt could not be verified, as the hook reported it.
   * The transition only carries the shared `stop-unverified` reason, which says
   * the kill was ordered but not that it happened; this keeps the hook's own
   * message (or the rejection's) for a diagnosis. Absent after a verified stop,
   * and cleared when a new attempt begins or a new incarnation starts.
   */
  readonly lastStopFailure?: string;
  /**
   * The exit code of the last `burst` run that completed. `null` means the
   * manager delivered the exit without a code, not that it succeeded.
   */
  readonly lastExitCode?: number | null;
  readonly lastTransition?: CapabilityTransition;
}

export interface CapabilityLease {
  readonly capabilityId: string;
  readonly generation?: number;
  /** Ends this lease. A stale lease may end, it may not publish. */
  release(): Result<void>;
  /** Proves this lease still speaks for the current generation. */
  publish(): Result<void>;
}

export interface CapabilityRegistryOptions {
  /** Injected clock. Tests advance it; production reads the wall clock. */
  readonly now?: () => number;
  /**
   * The only startup this phase performs: an in-process begin, awaited inside
   * `startupTimeoutMs`. Phase 2 replaces it with a real supervisor.
   *
   * A returned `err` means the worker did not come up, so the record goes
   * `STARTING -> FAILED` instead of `ACTIVE`. Coercing the awaited value to
   * `'started'` would record a dead worker as healthy.
   */
  readonly start?: (manifest: CapabilityManifest, traceId?: string) => Promise<Result<void>> | Result<void>;
  /**
   * Verified termination, awaited between `STOPPING` and `COLD`: the record
   * reaches `COLD` only once the worker is confirmed gone. Phase 2 replaces it
   * with a real supervisor stop; today nothing is spawned, so it is optional.
   *
   * A rejected hook and one that resolves `err` both write `STOPPING -> FAILED`
   * with `stop-unverified`, because "the stop was ordered" is not "the worker
   * stopped" — reporting `COLD` there would hand a live process to the next
   * acquire.
   */
  readonly stop?: (manifest: CapabilityManifest, traceId?: string) => Promise<Result<void>> | Result<void>;

  /**
   * How many transitions one capability keeps. A warm capability appends two
   * entries per acquire/release, so an unbounded history grows with uptime; the
   * newest entries are the ones `health()` and a diagnosis need.
   */
  readonly maxTransitions?: number;
  /** Optional bounded local trace projection for lifecycle observations (#136). */
  readonly traceProjection?: TraceProjection;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TTL_MS = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_TRANSITIONS = 64;

const ALLOWED_TRANSITIONS: Readonly<Record<CapabilityState, readonly CapabilityState[]>> = {
  REGISTERED: ['COLD'],
  COLD: ['STARTING'],
  STARTING: ['ACTIVE', 'FAILED'],
  // Phase 2 adds four edges. A real worker can die on its own and an unverified
  // kill has to be recorded, both written through `fail(id, reason)`; neither is
  // reachable from a requested stop. `COLD` is the completed `burst` edge: a
  // worker that ended its own run is finished, not dead, and the supervisor
  // reports the code with `complete`. A requested stop enters `STOPPING` and
  // leaves it as `COLD` when the hook verified the kill, or as `FAILED` when it
  // could not.
  ACTIVE: ['WARM_IDLE', 'STOPPING', 'COLD', 'FAILED'],
  WARM_IDLE: ['ACTIVE', 'STOPPING', 'COLD', 'FAILED'],
  STOPPING: ['COLD', 'FAILED'],
  FAILED: ['COLD'],
};

interface CapabilityRecord {
  readonly manifest: CapabilityManifest;
  state: CapabilityState;
  leaseCount: number;
  /** Monotonic per-capability lease number, so two live leases never share an id. */
  nextLeaseId: number;
  highestGeneration?: number;
  idleSince: number;
  starting: Promise<Result<void>> | undefined;
  /**
   * Bumped on entering `STOPPING` and when a new incarnation starts. The awaited
   * stop continuation captures it, so a hook that settles after the supervisor
   * already wrote `FAILED`, or after the record was recycled and restarted, writes
   * nothing: `FAILED -> COLD` must never be reachable through a late stop, and a
   * dead incarnation's verdict must not land on the live one.
   */
  stopEpoch: number;
  /** A stop a release still owes, marked while a lease is held. */
  pendingStop?: string | undefined;
  /** Bounded trace id of the call that marked `pendingStop` (#136). */
  pendingStopTraceId?: string | undefined;
  /**
   * The hook's own message for the last stop that could not be verified. The
   * transition reason is the shared `stop-unverified` vocabulary, so the
   * specific error would otherwise be dropped.
   */
  lastStopFailure?: string | undefined;
  /** The exit code of the last `burst` run that completed. */
  lastExitCode?: number | null | undefined;
  readonly transitions: CapabilityTransition[];
}

function invalid(message: string): Result<never> {
  return err(appError('INVALID_INPUT', message));
}

function conflict(message: string): Result<never> {
  return err(appError('CONFLICT', message, true));
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

/**
 * Trim and bound one optional trace context ref before projection. Malformed
 * refs (blank, control chars, unpaired surrogates) are dropped so a single bad
 * id cannot make validation reject and discard the whole observation.
 */
export function boundedTraceContextRef(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0
    || containsControlCharacters(trimmed)
    || containsUnpairedSurrogate(trimmed)) return undefined;
  return truncateTraceString(trimmed, MAX_TRACE_CONTEXT_FIELD_LENGTH).trim();
}

/**
 * Validates one input and fills the defaults. Registration is the only caller,
 * and a manifest is immutable afterwards, so a contract change is a `version`
 * bump rather than a runtime edit.
 */
export function normalizeCapabilityManifest(input: CapabilityManifestInput): Result<CapabilityManifest> {
  if (isBlank(input.id)) return invalid('capability id must not be empty');
  if (input.provides.length === 0) return invalid(`capability ${input.id} must provide at least one token`);
  if (input.provides.some(isBlank)) return invalid(`capability ${input.id} provides a blank token`);

  const version = input.version ?? 1;
  if (!Number.isInteger(version) || version < 1) return invalid(`capability ${input.id} version must be a positive integer`);

  const requires = input.requires ?? [];
  if (requires.includes(input.id)) {
    return invalid(`capability ${input.id} has a dependency cycle: ${input.id} -> ${input.id}`);
  }

  // A burst capability stops on its last release; the 60 s default belongs to
  // `on-demand`/`always`, whose warm window is worth keeping.
  const activation = input.activation ?? 'on-demand';
  const idleTtlMs = input.idleTtlMs ?? (activation === 'burst' ? 0 : DEFAULT_IDLE_TTL_MS);
  if (!isNonNegativeInteger(idleTtlMs)) return invalid(`capability ${input.id} idleTtlMs must be a non-negative integer`);

  const startupTimeoutMs = input.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  if (!isNonNegativeInteger(startupTimeoutMs)) {
    return invalid(`capability ${input.id} startupTimeoutMs must be a non-negative integer`);
  }

  const shutdownTimeoutMs = input.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (!isNonNegativeInteger(shutdownTimeoutMs)) {
    return invalid(`capability ${input.id} shutdownTimeoutMs must be a non-negative integer`);
  }

  return ok({
    id: input.id,
    version,
    provides: [...input.provides],
    requires: [...requires],
    externalRequires: [...(input.externalRequires ?? [])],
    runtimeKind: input.runtimeKind ?? 'in-process',
    activation,
    costClass: input.costClass ?? 'small',
    idleTtlMs,
    startupTimeoutMs,
    shutdownTimeoutMs,
    recyclable: input.recyclable ?? true,
    generationFenced: input.generationFenced ?? false,
    ...(input.healthProbe === undefined ? {} : { healthProbe: input.healthProbe }),
  });
}

export class CapabilityRegistry implements CapabilityLifecyclePort {
  private readonly records = new Map<string, CapabilityRecord>();

  public constructor(private readonly options: CapabilityRegistryOptions = {}) {}

  /**
   * Registers one manifest. `requires` is resolved against what is already
   * registered, so a dependency must be declared before its dependant: a longer
   * cycle is therefore unexpressible, and the only reachable one — a capability
   * requiring itself — is refused with the edge named.
   */
  public async register(input: CapabilityManifestInput): Promise<Result<CapabilityManifest>> {
    const normalized = normalizeCapabilityManifest(input);
    if (!normalized.ok) return normalized;
    const manifest = normalized.value;

    if (this.records.has(manifest.id)) {
      return conflict(`capability ${manifest.id} is already registered`);
    }

    for (const dependency of manifest.requires) {
      // `externalRequires` is the only place a token outside this registry may
      // be named, so a dependency only the host provides must not be borrowed
      // as a `requires` entry the registry would then try to start.
      if (!this.records.has(dependency)) {
        return invalid(`capability ${manifest.id} requires unregistered capability ${dependency}`);
      }
    }

    const record: CapabilityRecord = {
      manifest,
      state: 'REGISTERED',
      leaseCount: 0,
      nextLeaseId: 0,
      idleSince: 0,
      starting: undefined,
      stopEpoch: 0,
      transitions: [],
    };
    this.records.set(manifest.id, record);
    this.transition(record, 'COLD', 'registered');

    if (manifest.activation === 'always') {
      // Judge the whole chain before walking it: a boot that would be refused
      // one level down must not have started anything below that level first.
      const chainVerdict = this.chainVerdict(this.dependencyChain(record));
      if (!chainVerdict.ok) {
        this.records.delete(manifest.id);
        return chainVerdict;
      }
      const bootStarted: CapabilityRecord[] = [];
      const started = await this.startWithDependencies(record, 'boot', undefined, bootStarted);
      if (!started.ok) {
        // A failed boot must not leave a half-registered id behind (a retry
        // would get CONFLICT), and a dependency this boot started is `ACTIVE`
        // with no lease that the sweep would ever reclaim.
        this.releaseStarted(bootStarted);
        this.records.delete(manifest.id);
        return started;
      }
    }

    return ok(manifest);
  }

  public manifest(id: string): CapabilityManifest | undefined {
    return this.records.get(id)?.manifest;
  }

  public health(id: string): CapabilityHealth | undefined {
    const record = this.records.get(id);
    if (record === undefined) return undefined;
    const lastTransition = record.transitions.at(-1);
    return {
      id,
      state: record.state,
      leaseCount: record.leaseCount,
      ...(record.highestGeneration === undefined ? {} : { highestGeneration: record.highestGeneration }),
      ...(record.pendingStop === undefined ? {} : { pendingStop: record.pendingStop }),
      ...(record.lastStopFailure === undefined ? {} : { lastStopFailure: record.lastStopFailure }),
      ...(record.lastExitCode === undefined ? {} : { lastExitCode: record.lastExitCode }),
      ...(lastTransition === undefined ? {} : { lastTransition }),
    };
  }

  /** The transitions this capability still remembers, oldest first. */
  public transitions(id: string): readonly CapabilityTransition[] {
    return this.records.get(id)?.transitions ?? [];
  }

  /**
   * Takes a lease, starting the capability and everything on its `requires`
   * path when needed. Only the requested capability and its dependencies start;
   * unrelated capabilities are left where they are.
   */
  public async acquire(
    id: string,
    options: { readonly generation?: number; readonly traceId?: string } = {},
  ): Promise<Result<CapabilityLease>> {
    const record = this.records.get(id);
    if (record === undefined) return invalid(`capability ${id} is not registered`);

    // Validate first, commit the generation only once this acquire has a lease:
    // a refused acquire must not raise the fence against the caller that holds it.
    const fence = this.checkGeneration(record, options.generation);
    if (!fence.ok) return fence;

    const verdict = this.startVerdict(record);
    if (!verdict.ok) return verdict;

    const chain = this.dependencyChain(record);
    // A dependency of a dependency can be FAILED or EVICTED, so the whole
    // chain is judged here: refusing only for the target would still walk the
    // chain far enough to spawn a COLD capability below the broken one.
    const chainVerdict = this.chainVerdict(chain);
    if (!chainVerdict.ok) return chainVerdict;

    const traceId = readLifecycleTraceId(options);
    const acquireStarted: CapabilityRecord[] = [];
    const started = await this.startWithDependencies(record, 'acquire', traceId, acquireStarted);
    if (!started.ok) {
      // A dependency this acquire started is `ACTIVE` with no lease and the
      // sweep only visits `WARM_IDLE`, so hand each one back to the idle path
      // here instead of leaving it resident for the process lifetime.
      this.releaseStarted(acquireStarted, traceId);
      return started;
    }

    if (record.state === 'WARM_IDLE') this.transition(record, 'ACTIVE', 'acquired while warm', traceId);

    const generation = options.generation;
    if (generation !== undefined) record.highestGeneration = Math.max(record.highestGeneration ?? generation, generation);
    const leaseId = record.nextLeaseId;
    record.nextLeaseId += 1;
    // The dependencies are leased by the lease that needs them: started-once
    // without accounting would leave them resident forever, and the TTL that
    // reclaims a warm capability would have nothing to reclaim them against.
    for (const dependency of chain) this.takeLease(dependency, traceId);
    this.takeLease(record, traceId);

    let released = false;
    return ok({
      capabilityId: id,
      ...(generation === undefined ? {} : { generation }),
      release: (): Result<void> => {
        if (released) return conflict(`capability ${id} lease ${leaseId} was already released`);
        released = true;
        for (const dependency of chain) this.releaseLease(dependency, traceId);
        this.releaseLease(record, traceId);
        return ok(undefined);
      },
      publish: (): Result<void> => {
        if (released) return conflict(`capability ${id} lease ${leaseId} was released and cannot publish`);
        if (!record.manifest.generationFenced) return ok(undefined);
        if (generation === undefined) return invalid(`capability ${id} is generation-fenced and this lease names no generation`);
        if (record.highestGeneration !== undefined && generation < record.highestGeneration) {
          return conflict(
            `capability ${id} lease speaks for generation ${generation}, current is ${record.highestGeneration}`,
          );
        }
        return ok(undefined);
      },
    });
  }

  /**
   * Reclaims warm capabilities whose idle TTL has elapsed. Phase 3 calls this
   * from a pressure signal; phase 1 calls it from a clock tick or a test.
   */
  public async sweep(options: CapabilityLifecycleOptions = {}): Promise<void> {
    const traceId = readLifecycleTraceId(options);
    const now = this.now();
    for (const record of this.records.values()) {
      if (record.state !== 'WARM_IDLE') continue;
      if (record.leaseCount > 0) continue;
      if (!record.manifest.recyclable) continue;
      if (now - record.idleSince < record.manifest.idleTtlMs) continue;
      // Sequential on purpose: the `stop` hook owns a real process in phase 2,
      // and one reclaim at a time keeps the reason on each transition truthful.
      await this.stop(record, 'idle TTL elapsed', traceId);
    }
  }

  /** Returns a failed capability to `COLD` so the next acquire can retry it. */
  public recycle(id: string, options: CapabilityLifecycleOptions = {}): Result<void> {
    const record = this.records.get(id);
    if (record === undefined) return invalid(`capability ${id} is not registered`);
    if (record.state !== 'FAILED') return conflict(`capability ${id} is ${record.state}, only FAILED can be recycled`);
    this.transition(record, 'COLD', 'recycled', readLifecycleTraceId(options));
    return ok(undefined);
  }

  private checkGeneration(record: CapabilityRecord, generation: number | undefined): Result<void> {
    if (record.manifest.generationFenced && generation === undefined) {
      return invalid(`capability ${record.manifest.id} is generation-fenced and requires a generation`);
    }
    if (generation === undefined) return ok(undefined);
    if (!Number.isInteger(generation) || generation < 0) {
      return invalid(`capability ${record.manifest.id} generation must be a non-negative integer`);
    }
    if (record.highestGeneration !== undefined && generation < record.highestGeneration) {
      return conflict(
        `capability ${record.manifest.id} generation ${generation} is stale, highest seen is ${record.highestGeneration}`,
      );
    }
    return ok(undefined);
  }

  /**
   * Every transitive dependency of one capability, dependencies first. The
   * registration rules refused longer cycles, so the walk terminates.
   */
  private dependencyChain(record: CapabilityRecord): CapabilityRecord[] {
    const chain: CapabilityRecord[] = [];
    const walk = (current: CapabilityRecord): void => {
      for (const dependency of current.manifest.requires) {
        const dependencyRecord = this.records.get(dependency);
        if (dependencyRecord === undefined || chain.includes(dependencyRecord)) continue;
        chain.push(dependencyRecord);
        walk(dependencyRecord);
      }
    };
    walk(record);
    return chain;
  }

  private takeLease(record: CapabilityRecord, traceId?: string): void {
    if (record.state === 'WARM_IDLE') this.transition(record, 'ACTIVE', 'leased', traceId);
    record.leaseCount += 1;
    record.idleSince = 0;
  }

  private releaseLease(record: CapabilityRecord, traceId?: string): void {
    record.leaseCount -= 1;
    if (record.leaseCount !== 0) return;
    const pendingStop = record.pendingStop;
    const pendingStopTraceId = record.pendingStopTraceId;
    record.pendingStop = undefined;
    record.pendingStopTraceId = undefined;
    // A lease cannot await, so the stop a `reclaim` marked is started here and
    // the terminal transition is written when the hook settles. The releaser
    // observes the outcome through `health(id)`; a hook that could not verify
    // the kill keeps its message there as `lastStopFailure`.
    if (pendingStop !== undefined) {
      void this.stop(record, pendingStop, pendingStopTraceId ?? traceId);
      return;
    }
    this.releaseIdle(record, traceId);
  }

  /**
   * The targeted stop a pressure governor asks for with the ids `evictionPlan`
   * returned. On a leased id it only marks the pending stop: a lease forbids a
   * kill, so `releaseLease` completes it when the last holder lets go.
   */
  public async reclaim(id: string, options: CapabilityLifecycleOptions = {}): Promise<Result<void>> {
    const record = this.records.get(id);
    if (record === undefined) return invalid(`capability ${id} is not registered`);
    if (!record.manifest.recyclable) return ok(undefined);
    if (record.state !== 'ACTIVE' && record.state !== 'WARM_IDLE') return ok(undefined);
    const traceId = readLifecycleTraceId(options);
    if (record.leaseCount > 0) {
      record.pendingStop = 'reclaimed while leased';
      record.pendingStopTraceId = traceId;
      return ok(undefined);
    }
    return this.stop(record, 'reclaimed', traceId);
  }

  /**
   * The only write a worker death needs: the supervisor holds no lifecycle
   * state, so an unrequested exit or an unverified kill is written here, by the
   * module that owns the transition. `leaseCount` is deliberately not consulted:
   * a lease cannot keep a dead process in the registry, and `acquire` refuses
   * `FAILED`, so the holder still releases normally.
   */
  public complete(id: string, exitCode: number | null, options: CapabilityLifecycleOptions = {}): Result<void> {
    const record = this.records.get(id);
    if (record === undefined) return invalid(`capability ${id} is not registered`);
    if (record.state !== 'ACTIVE' && record.state !== 'WARM_IDLE') {
      // A completion after a stop or a death writes nothing: `COLD` and `FAILED`
      // are terminal for this writer too. Unlike `fail`, this is not shared with
      // a requested stop — `fail` deliberately still writes `STOPPING -> FAILED`.
      return ok(undefined);
    }
    record.lastExitCode = exitCode;
    this.transition(record, 'COLD', 'completed', readLifecycleTraceId(options));
    return ok(undefined);
  }

  public fail(id: string, reason: string, options: CapabilityLifecycleOptions = {}): Result<void> {
    const record = this.records.get(id);
    if (record === undefined) return invalid(`capability ${id} is not registered`);
    if (record.state !== 'ACTIVE' && record.state !== 'WARM_IDLE' && record.state !== 'STOPPING') {
      // The second writer of the same death is a no-op: `FAILED` is the state
      // both of them write, and neither may move it anywhere else.
      return ok(undefined);
    }
    this.transition(record, 'FAILED', reason, readLifecycleTraceId(options));
    return ok(undefined);
  }

  /** One entry per registered capability: the facts an eviction plan compares. */
  public snapshot(): readonly EvictionCandidate[] {
    return [...this.records.values()].map((record) => ({
      id: record.manifest.id,
      state: record.state,
      leaseCount: record.leaseCount,
      idleSince: record.idleSince,
      idleTtlMs: record.manifest.idleTtlMs,
      recyclable: record.manifest.recyclable,
    }));
  }

  /**
   * Starts a capability and everything on its `requires` path, depth-first and
   * dependencies before dependants. Registration refused longer cycles, so the
   * walk terminates.
   */
  private async startWithDependencies(
    record: CapabilityRecord,
    reason: string,
    traceId?: string,
    started: CapabilityRecord[] = [],
  ): Promise<Result<void>> {
    for (const dependency of record.manifest.requires) {
      const dependencyRecord = this.records.get(dependency);
      if (dependencyRecord === undefined) {
        return invalid(`capability ${record.manifest.id} requires unregistered capability ${dependency}`);
      }
      const walked = await this.startWithDependencies(dependencyRecord, 'dependency', traceId, started);
      if (!walked.ok) return walked;
    }
    // `COLD` is the only state this call can have changed by starting: a record
    // that was already `ACTIVE`, `WARM_IDLE` or `STARTING` belongs to somebody
    // else, and the failure cleanup must not hand it back.
    const wasCold = record.state === 'COLD';
    const result = await this.start(record, reason, traceId);
    if (result.ok && wasCold) started.push(record);
    return result;
  }

  /**
   * Hands the records a failed start actually started back to the idle path.
   * A record another caller already leased keeps running, and one that was
   * resident before the failure is not in the list at all.
   */
  private releaseStarted(started: readonly CapabilityRecord[], traceId?: string): void {
    for (const record of started) {
      if (record.state === 'ACTIVE' && record.leaseCount === 0) this.releaseIdle(record, traceId);
    }
  }

  /**
   * The shared refusal: only `COLD` can start, only `ACTIVE`/`WARM_IDLE` need no
   * start and `STARTING` is already on its way. `acquire()` and an `always` boot
   * ask this for the whole `requires` chain before walking it, so a doomed
   * start spawns nothing at all.
   */
  private startVerdict(record: CapabilityRecord): Result<void> {
    if (
      record.state === 'COLD' ||
      record.state === 'ACTIVE' ||
      record.state === 'WARM_IDLE' ||
      record.state === 'STARTING'
    ) {
      return ok(undefined);
    }
    return conflict(`capability ${record.manifest.id} cannot start from ${record.state}`);
  }

  /** `startVerdict` over every dependency, so nothing below a doomed record runs. */
  private chainVerdict(chain: readonly CapabilityRecord[]): Result<void> {
    for (const record of chain) {
      const verdict = this.startVerdict(record);
      if (!verdict.ok) return verdict;
    }
    return ok(undefined);
  }

  /** `COLD -> STARTING -> ACTIVE`, or `STARTING -> FAILED` on an error or timeout. */
  private async start(record: CapabilityRecord, reason: string, traceId?: string): Promise<Result<void>> {
    if (record.state === 'ACTIVE' || record.state === 'WARM_IDLE') return ok(undefined);
    if (record.state === 'STARTING') return record.starting ?? ok(undefined);
    const verdict = this.startVerdict(record);
    if (!verdict.ok) return verdict;

    this.transition(record, 'STARTING', reason, traceId);
    // A new incarnation starts with no verdict from the one before it. The epoch
    // bump is what enforces that: a stop hook still out from the previous
    // incarnation captured the old number, so it can neither write the record nor
    // stamp its failure here after this start.
    record.stopEpoch += 1;
    delete record.lastStopFailure;
    const pending = (async (): Promise<Result<void>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), record.manifest.startupTimeoutMs);
        timer.unref();      });
      try {
        const outcome = await Promise.race([
          Promise.resolve(this.options.start?.(record.manifest, traceId)).then((started) => ({
            timedOut: false as const,
            started: started ?? ok(undefined),
          })),
          timedOut.then(() => ({ timedOut: true as const, started: ok(undefined) })),
        ]);
        if (outcome.timedOut) {
          this.transition(record, 'FAILED', 'startup timed out', traceId);
          return err(appError('PROCESS_TIMEOUT', `capability ${record.manifest.id} did not start in time`, true));
        }
        if (!outcome.started.ok) {
          // Same `FAILED` wording a thrown error produces; the caller's own
          // error is returned rather than masked as `INTERNAL_ERROR`.
          this.transition(record, 'FAILED', `startup failed: ${outcome.started.error.message}`, traceId);
          return outcome.started;
        }
      } catch (error) {
        this.transition(record, 'FAILED', `startup failed: ${error instanceof Error ? error.message : String(error)}`, traceId);
        return err(appError('INTERNAL_ERROR', `capability ${record.manifest.id} failed to start`, true));
      } finally {
        clearTimeout(timer);
      }
      this.transition(record, 'ACTIVE', 'started', traceId);
      return ok(undefined);
    })();
    record.starting = pending;
    try {
      return await pending;
    } finally {
      record.starting = undefined;
    }
  }

  /** What the last release leads to: warm, or straight out when the TTL is `0`. */
  private releaseIdle(record: CapabilityRecord, traceId?: string): void {
    if (record.state !== 'ACTIVE') return;
    if (record.manifest.idleTtlMs === 0) {
      // `release()` is synchronous and stays that way, so this stop is started
      // and not awaited: the caller reads the outcome from `health(id)`, which
      // reports `COLD` (or `FAILED` when the hook could not verify the stop).
      void this.stop(record, 'idle TTL is zero', traceId);
      return;
    }
    record.idleSince = this.now();
    this.transition(record, 'WARM_IDLE', 'idle', traceId);
  }

  /**
   * `STOPPING -> COLD`, written only after the `stop` hook confirms the worker is
   * gone. A capability that promised to stay resident for the process lifetime
   * (`recyclable: false`) never reaches here, and neither does one holding a
   * lease.
   */
  private async stop(record: CapabilityRecord, reason: string, traceId?: string): Promise<Result<void>> {
    if (!record.manifest.recyclable || record.leaseCount > 0) return ok(undefined);
    if (record.state !== 'ACTIVE' && record.state !== 'WARM_IDLE') return ok(undefined);
    this.transition(record, 'STOPPING', reason, traceId);
    record.stopEpoch += 1;
    const epoch = record.stopEpoch;
    // A new attempt starts with no verdict; the field describes the last stop
    // that finished, so a stale message must not outlive the attempt that wrote it.
    delete record.lastStopFailure;

    let failure: Result<void> | undefined;
    const hook = this.options.stop;
    if (hook !== undefined) {
      try {
        const stopped = await hook(record.manifest, traceId);
        if (!stopped.ok) failure = stopped;
      } catch (error) {
        // Same verdict for a rejected hook as for one that resolves `err`: the
        // kill was ordered, not verified, so `COLD` would be a lie.
        failure = err(
          appError(
            'INTERNAL_ERROR',
            `capability ${record.manifest.id} failed to stop: ${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
      }
    }

    // Kept even when another writer already settled the record: the hook still
    // failed, and that message is the only account of why the stop is unverified.
    // The epoch, not the state, is the proof this message belongs to the attempt
    // that is still standing: a hook that settles after a newer attempt began
    // must not overwrite that attempt's verdict.
    if (failure !== undefined && !failure.ok && record.stopEpoch === epoch) {
      record.lastStopFailure = failure.error.message;
    }

    // The supervisor writes `FAILED` for this same attempt when its deadline
    // passes; whichever writer lands second must not move the record again.
    // Read through a method: `transition` mutates the record, so the compiler's
    // narrowing of the pre-`STOPPING` check would otherwise be stale here.
    if (this.readState(record) !== 'STOPPING' || record.stopEpoch !== epoch) {
      return failure ?? ok(undefined);
    }
    if (failure !== undefined) {
      this.transition(record, 'FAILED', 'stop-unverified', traceId);
      return failure;
    }
    this.transition(record, 'COLD', 'stopped', traceId);
    return ok(undefined);
  }

  /**
   * The live state, read through a call: `transition` mutates the record, so a
   * narrowing the compiler derived before that call would be stale.
   */
  private readState(record: CapabilityRecord): CapabilityState {
    return record.state;
  }

  private transition(record: CapabilityRecord, to: CapabilityState, reason: string, traceId?: string): void {
    const from = record.state;
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new Error(`capability ${record.manifest.id} cannot move ${from} -> ${to}`);
    }
    const boundedTraceId = readLifecycleTraceId(traceId === undefined ? undefined : { traceId });
    const at = this.now();
    record.state = to;
    record.transitions.push({
      id: record.manifest.id,
      from,
      to,
      reason,
      at,
      ...(boundedTraceId === undefined ? {} : { traceId: boundedTraceId }),
    });
    const cap = this.transitionCap();
    if (record.transitions.length > cap) record.transitions.splice(0, record.transitions.length - cap);
    this.observeTransition(boundedTraceId, record.manifest.id, from, to, reason, at);
  }

  /**
   * Records one bounded lifecycle observation under the transition's trace id.
   * The free-text reason (which can carry hook error messages) is mapped to a
   * fixed event vocabulary, never copied; projection failures are swallowed.
   */
  private observeTransition(
    traceId: string | undefined,
    capabilityId: string,
    from: CapabilityState,
    to: CapabilityState,
    reason: string,
    at: number,
  ): void {
    const projection = this.options.traceProjection;
    if (projection === undefined || traceId === undefined) return;
    const attributes: Record<string, TraceAttributeValue> = {
      'capability.observation': 'lifecycle_transition',
      'capability.event': lifecycleEvent(reason),
      'capability.from': from,
      'capability.to': to,
    };
    const boundedCapabilityId = boundedTraceContextRef(capabilityId);
    const context: TraceContext = {
      traceId,
      spanId: createTraceSpanId(),
      ...(boundedCapabilityId === undefined ? {} : { capabilityId: boundedCapabilityId }),
    };
    try {
      projection.record({
        context,
        timestampMs: at,
        attributes: sanitizeTraceAttributes(attributes),
      });
    } catch {
      // Trace observation is best-effort and never blocks lifecycle transitions.
    }
  }

  /**
   * `maxTransitions` is clamped rather than trusted: a non-positive or
   * fractional value would empty the history (dropping the `lastTransition`
   * `health()` promises) or truncate the splice count to zero, silently
   * disabling the cap.
   */
  private transitionCap(): number {
    const configured = this.options.maxTransitions ?? DEFAULT_MAX_TRANSITIONS;
    if (!Number.isFinite(configured)) return DEFAULT_MAX_TRANSITIONS;
    return Math.max(1, Math.floor(configured));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function readLifecycleTraceId(options: CapabilityLifecycleOptions | undefined): string | undefined {
  const traceId = options?.traceId;
  return traceId !== undefined && isTraceId(traceId) ? traceId : undefined;
}

/** Bounded event vocabulary for lifecycle observations; raw reasons never leave the registry. */
function lifecycleEvent(reason: string): string {
  if (reason === 'recycled') return 'recycled';
  if (reason === 'reclaimed' || reason.startsWith('reclaimed ')) return 'reclaimed';
  if (reason === 'idle TTL elapsed' || reason === 'idle TTL is zero') return 'idle_reclaim';
  if (reason === 'stopped') return 'stopped';
  if (reason === 'started') return 'started';
  if (reason === 'completed') return 'completed';
  if (reason.startsWith('startup ')) return 'startup_failed';
  if (reason === 'stop-unverified') return 'stop_unverified';
  if (reason === 'worker-exited') return 'worker_exited';
  if (reason === 'idle') return 'idle_reclaim';
  if (reason === 'acquired while warm') return 'warm_acquire';
  if (reason === 'acquire' || reason === 'boot' || reason === 'dependency'
    || reason === 'leased') return 'start';
  return 'other';
}
