/**
 * Thai-RAG provider contract (#140 provider-contract suite).
 *
 * `provider-contract.ts` is the only place Unified decides whether a Thai-RAG
 * provider may serve a workspace: lifecycle transitions, the handshake gate that
 * admits a provider at all, the payload reader that turns a transport result into
 * that handshake, and the error vocabulary that decides retryability. Every rule
 * here has a false-positive shape that would admit a provider it should refuse, so
 * each family is pinned on both sides of its boundary with synthetic fixtures.
 */

import {
  THAI_RAG_CANCEL_CAPABILITY,
  THAI_RAG_CANCEL_CONTRACT_FINGERPRINT,
  THAI_RAG_CANCEL_INDEX_JOB_CONTRACT_VERSION,
  THAI_RAG_CONTRACT_FINGERPRINT,
  THAI_RAG_CONSTRAINT_RESOLUTION_CAPABILITY,
  THAI_RAG_CONSTRAINT_RESOLUTION_CONTRACT_FINGERPRINT,
  THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
  THAI_RAG_EMBEDDING_PREPROCESSING_VERSION,
  THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT,
  THAI_RAG_LEGACY_EMBEDDING_PROFILE,
  THAI_RAG_PRODUCTION_BRIDGE,
  THAI_RAG_REQUIRED_CAPABILITIES,
  createProviderHealth,
  isEmbeddingIndexGenerationCompatible,
  isProviderHealthReady,
  isThaiRagProviderErrorCode,
  mapThaiRagProviderErrorCode,
  parseThaiRagHandshakePayload,
  transitionProviderState,
  validateThaiRagHandshake,
} from '../../packages/thai-rag/dist/index.js';

export const name = 'provider-contract';

const DIGEST = '0123456789abcdef'.repeat(4);

const handshake = {
  providerId: 'thai-rag',
  providerVersion: '0.1.0',
  contractVersion: '1.0',
  compatibilityRange: { min: '1.0', max: '1.x' },
  contractFingerprint: THAI_RAG_CONTRACT_FINGERPRINT,
  indexJobContractVersion: '1.0',
  capabilities: [...THAI_RAG_REQUIRED_CAPABILITIES],
  workspaceScopeModel: 'explicit_workspace_id',
  health: 'ready',
  embedding: {
    profile: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
    model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:${DIGEST}`,
    dimension: 768,
    preprocessingVersion: '1',
  },
  generation: {
    contract: THAI_RAG_CONTRACT_FINGERPRINT,
    embedding: THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE,
    index: '1',
    storage: 'sqlite',
  },
  workspaceId: '11111111-1111-4111-8111-111111111111',
  workspaceReady: true,
  embeddingIndexGeneration: 1,
};

const withHandshake = (patch) => ({ ...handshake, ...patch });
const withEmbedding = (patch) => withHandshake({ embedding: { ...handshake.embedding, ...patch } });
const withGeneration = (patch) => withHandshake({ generation: { ...handshake.generation, ...patch } });
const components = (patch = {}) => ({
  workerReachable: true,
  sqliteAvailable: true,
  ftsAvailable: true,
  vectorStoreAvailable: true,
  embedderAvailable: true,
  lexicalRetrievalAvailable: true,
  semanticRetrievalAvailable: true,
  activeJobs: [],
  ...patch,
});
const rejected = (result, reason) => result.ok === false
  && result.error.code === 'CONFLICT'
  && result.error.recoverable === true
  && result.error.details?.reason === reason;
const accepted = (result) => result.ok === true;
// An early shape gate refuses with the reason alone; only the later drift gate carries `expected`.
const rejectedEarly = (result, reason) => rejected(result, reason) && result.error.details?.expected === undefined;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const payload = {
  provider_id: handshake.providerId,
  provider_version: handshake.providerVersion,
  contract_version: handshake.contractVersion,
  compatibility_range: handshake.compatibilityRange,
  contract_fingerprint: handshake.contractFingerprint,
  index_job_contract_version: handshake.indexJobContractVersion,
  capabilities: handshake.capabilities,
  workspace_scope_model: handshake.workspaceScopeModel,
  state: handshake.health,
  embedding: {
    profile: handshake.embedding.profile,
    model: handshake.embedding.model,
    dimension: handshake.embedding.dimension,
    preprocessing_version: handshake.embedding.preprocessingVersion,
  },
  generation: handshake.generation,
  workspace_id: handshake.workspaceId,
  workspace_ready: handshake.workspaceReady,
  embedding_index_generation: handshake.embeddingIndexGeneration,
};
const withPayload = (patch) => ({ ...payload, ...patch });

const LIFECYCLE_STATES = ['stopped', 'starting', 'ready', 'degraded', 'stopping'];
// The documented table, spelled out here so adding an edge in the source flips a metric.
const DOCUMENTED_TRANSITIONS = new Set([
  'stopped>starting',
  'starting>ready',
  'starting>degraded',
  'starting>stopped',
  'ready>degraded',
  'ready>stopping',
  'ready>starting',
  'degraded>ready',
  'degraded>stopping',
  'degraded>starting',
  'stopping>stopped',
]);

export async function run() {
  const malformedPayloads = [
    ['payload-not-record', 'handshake'],
    ['missing-provider-id', withPayload({ provider_id: undefined })],
    ['provider-id-not-string', withPayload({ provider_id: 7 })],
    ['missing-provider-version', withPayload({ provider_version: undefined })],
    ['contract-version-not-string', withPayload({ contract_version: 1 })],
    ['compatibility-range-not-record', withPayload({ compatibility_range: '1.0-1.x' })],
    ['range-min-not-string', withPayload({ compatibility_range: { min: 1, max: '1.x' } })],
    ['range-max-not-string', withPayload({ compatibility_range: { min: '1.0', max: 1 } })],
    ['fingerprint-not-string', withPayload({ contract_fingerprint: 42 })],
    ['index-job-version-not-string', withPayload({ index_job_contract_version: 1.1 })],
    ['capabilities-not-array', withPayload({ capabilities: 'remember' })],
    ['capability-not-string', withPayload({ capabilities: [1] })],
    ['scope-model-not-string', withPayload({ workspace_scope_model: null })],
    ['state-not-string', withPayload({ state: 1 })],
    ['embedding-not-record', withPayload({ embedding: 'gemma' })],
    ['embedding-profile-not-string', withPayload({ embedding: { ...payload.embedding, profile: 1 } })],
    ['embedding-model-not-string', withPayload({ embedding: { ...payload.embedding, model: 1 } })],
    ['dimension-not-number', withPayload({ embedding: { ...payload.embedding, dimension: '768' } })],
    ['generation-not-record', withPayload({ generation: 'v1' })],
    ['generation-contract-not-string', withPayload({ generation: { ...payload.generation, contract: 1 } })],
    ['generation-embedding-not-string', withPayload({ generation: { ...payload.generation, embedding: 1 } })],
    ['generation-index-not-string', withPayload({ generation: { ...payload.generation, index: 1 } })],
    ['generation-missing-storage', withPayload({ generation: { ...payload.generation, storage: undefined } })],
    ['index-generation-not-number', withPayload({ embedding_index_generation: '1' })],
    ['degraded-reason-not-string', withPayload({ degraded_reasons: [1] })],
    ['degraded-reasons-not-array', withPayload({ degraded_reasons: 'embedder' })],
    ['revision-manifest-not-boolean', withPayload({ revision_manifest: 'yes' })],
    ['expected-hash-fence-not-boolean', withPayload({ expected_hash_fence: 1 })],
    ['preprocessing-version-not-string', withPayload({ embedding: { ...payload.embedding, preprocessing_version: 1 } })],
  ];

  return {
    metrics: {
      // ---- lifecycle --------------------------------------------------------------------------
      // Every transition the state machine documents is accepted, including the restart edges.
      followsLifecycleTransitions: [
        ['stopped', 'starting'],
        ['starting', 'ready'],
        ['starting', 'degraded'],
        ['starting', 'stopped'],
        ['ready', 'degraded'],
        ['ready', 'stopping'],
        ['ready', 'starting'],
        ['degraded', 'ready'],
        ['degraded', 'stopping'],
        ['degraded', 'starting'],
        ['stopping', 'stopped'],
      ].every(([from, to]) => {
        const result = transitionProviderState(from, to);
        return result.ok === true && result.value === to;
      }) ? 1 : 0,
      // Skipping a state, re-entering the current one and leaving `stopping` upwards are refusals.
      refusesSkippedTransitions: [
        ['stopped', 'ready'],
        ['stopped', 'stopping'],
        ['stopping', 'ready'],
        ['stopping', 'starting'],
        ['ready', 'ready'],
        ['degraded', 'degraded'],
        ['stopping', 'stopping'],
      ].every(([from, to]) => (() => {
        const result = transitionProviderState(from, to);
        return result.ok === false && result.error.code === 'CONFLICT' && result.error.recoverable === true;
      })()) ? 1 : 0,
      // Every pair of the five states is exercised, and acceptance matches the documented table
      // exactly — a transition added to the source flips this metric.
      pinsLifecycleTransitionTable:
        LIFECYCLE_STATES.every((from) => LIFECYCLE_STATES.every((to) => {
          const allowed = DOCUMENTED_TRANSITIONS.has(`${from}>${to}`);
          const result = transitionProviderState(from, to);
          return allowed ? result.ok === true && result.value === to : result.ok === false;
        })) ? 1 : 0,
      // A transition refusal is a retryable CONFLICT and names both ends in its message.
      reportsTransitionRefusal: (() => {
        const result = transitionProviderState('stopped', 'ready');
        return result.ok === false
          && result.error.code === 'CONFLICT'
          && result.error.recoverable === true
          && result.error.message.includes('stopped')
          && result.error.message.includes('ready');
      })() ? 1 : 0,
      // ---- health -----------------------------------------------------------------------------
      // A fresh health record is the stopped state at the current schema, with no timestamps.
      createsStoppedHealth: (() => {
        const health = createProviderHealth('4.61.0', 3);
        return same(health, {
          schemaVersion: 1,
          providerId: 'thai-rag',
          providerVersion: '4.61.0',
          indexJobContractVersion: '1.0',
          state: 'stopped',
          embeddingIndexGeneration: 3,
        });
      })() ? 1 : 0,
      // Readiness needs `ready` and an absent-or-empty degradation list; either alone is not enough.
      pinsHealthReadiness:
        isProviderHealthReady({ ...createProviderHealth('4.61.0', 1), state: 'ready' }) === true
          && isProviderHealthReady({ ...createProviderHealth('4.61.0', 1), state: 'ready', degradation: [] }) === true
          && isProviderHealthReady({ ...createProviderHealth('4.61.0', 1), state: 'degraded' }) === false
          && isProviderHealthReady({ ...createProviderHealth('4.61.0', 1), state: 'ready', degradation: ['embedder'] }) === false
          ? 1
          : 0,
      // ---- generation compatibility -----------------------------------------------------------
      // Only equal, positive, integer generations may be served together.
      requiresMatchingGeneration:
        isEmbeddingIndexGenerationCompatible(3, 3) === true
          // Generation 1 is a real generation: a strict `> 1` reading would reject the first index.
          && isEmbeddingIndexGenerationCompatible(1, 1) === true
          && isEmbeddingIndexGenerationCompatible(3, 2) === false
          && isEmbeddingIndexGenerationCompatible(2, 3) === false
          ? 1
          : 0,
      // Zero, negatives, fractions and non-finite numbers are not generations, even when equal.
      refusesInvalidGeneration:
        isEmbeddingIndexGenerationCompatible(0, 0) === false
          && isEmbeddingIndexGenerationCompatible(-1, -1) === false
          && isEmbeddingIndexGenerationCompatible(2.5, 2.5) === false
          && isEmbeddingIndexGenerationCompatible(Number.NaN, Number.NaN) === false
          && isEmbeddingIndexGenerationCompatible(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY) === false
          && isEmbeddingIndexGenerationCompatible(1, 1.5) === false
          ? 1
          : 0,
      // ---- handshake admission ----------------------------------------------------------------
      // The canonical fixture is admitted and returned unchanged (it is already normalised).
      acceptsCompatibleHandshake:
        accepted(validateThaiRagHandshake(handshake)) && same(validateThaiRagHandshake(handshake).value, handshake)
          ? 1
          : 0,
      // A newer minor inside the provider's own range is compatible, not legacy.
      acceptsMinorInRange:
        accepted(validateThaiRagHandshake(withHandshake({ contractVersion: '1.1' }))) ? 1 : 0,
      // A version above the provider's declared maximum, or in another major, is a mismatch.
      refusesContractVersionOutOfRange:
        rejected(validateThaiRagHandshake(withHandshake({ contractVersion: '1.2', compatibilityRange: { min: '1.0', max: '1.1' } })), 'contract-version-mismatch')
          && rejected(validateThaiRagHandshake(withHandshake({ contractVersion: '2.0' })), 'contract-version-mismatch')
          // Another major is refused even when the declared range spans it: the provider major must
          // equal Unified's, not merely intersect the range.
          && rejected(
            validateThaiRagHandshake(withHandshake({ contractVersion: '2.0', compatibilityRange: { min: '1.0', max: '3.0' } })),
            'contract-version-mismatch',
          )
          // A provider at its own declared maximum is inside the range: the bound is inclusive.
          && accepted(
            validateThaiRagHandshake(withHandshake({ contractVersion: '1.1', compatibilityRange: { min: '1.0', max: '1.1' } })),
          )
          ? 1
          : 0,
      // The provider id is a closed set: another provider's handshake is refused before anything else.
      refusesForeignProvider:
        rejected(validateThaiRagHandshake(withHandshake({ providerId: 'other-rag' })), 'provider-id-mismatch') ? 1 : 0,
      // A fingerprint that no conformance fixture attests is refused.
      refusesUnknownFingerprint:
        rejected(validateThaiRagHandshake(withHandshake({ contractFingerprint: 'deadbeef' })), 'fingerprint-mismatch') ? 1 : 0,
      // The index-job version must be the one the attested fingerprint carries, in both directions.
      pinsFingerprintJobContract:
        rejected(
          validateThaiRagHandshake(withHandshake({
            contractFingerprint: THAI_RAG_CANCEL_CONTRACT_FINGERPRINT,
            indexJobContractVersion: '1.0',
            capabilities: [...THAI_RAG_REQUIRED_CAPABILITIES, THAI_RAG_CANCEL_CAPABILITY],
            generation: { ...handshake.generation, contract: THAI_RAG_CANCEL_CONTRACT_FINGERPRINT },
          })),
          'index-job-contract-mismatch',
        )
          && rejected(
            validateThaiRagHandshake(withHandshake({ indexJobContractVersion: THAI_RAG_CANCEL_INDEX_JOB_CONTRACT_VERSION })),
            'index-job-contract-mismatch',
          )
          ? 1
          : 0,
      // A fingerprint that requires extra capabilities is refused when they are absent.
      requiresAttestedCapabilities: (() => {
        const result = validateThaiRagHandshake(withHandshake({
          contractFingerprint: THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT,
          indexJobContractVersion: THAI_RAG_CANCEL_INDEX_JOB_CONTRACT_VERSION,
          generation: { ...handshake.generation, contract: THAI_RAG_LEGACY_ADOPTION_CONTRACT_FINGERPRINT },
        }));
        return rejected(result, 'missing-capability')
          && result.error.details?.message === undefined
          && result.error.message.includes(THAI_RAG_CANCEL_CAPABILITY);
      })() ? 1 : 0,
      // The constraint-resolution contract is a fourth attested row: it is admitted only with
      // the extra capability it names, and the capability alone does not stand in for it.
      pinsConstraintResolutionContract: (() => {
        const attested = {
          contractFingerprint: THAI_RAG_CONSTRAINT_RESOLUTION_CONTRACT_FINGERPRINT,
          indexJobContractVersion: THAI_RAG_CANCEL_INDEX_JOB_CONTRACT_VERSION,
          generation: { ...handshake.generation, contract: THAI_RAG_CONSTRAINT_RESOLUTION_CONTRACT_FINGERPRINT },
        };
        const capabilities = [
          ...THAI_RAG_REQUIRED_CAPABILITIES,
          THAI_RAG_CANCEL_CAPABILITY,
          'adopt_legacy_index',
          THAI_RAG_CONSTRAINT_RESOLUTION_CAPABILITY,
        ];
        return validateThaiRagHandshake(withHandshake({ ...attested, capabilities })).ok === true
          && rejected(
            validateThaiRagHandshake(withHandshake({ ...attested, capabilities: capabilities.slice(0, -1) })),
            'missing-capability',
          );
      })() ? 1 : 0,
      // Canonical `explicit_workspace_id` scope is required; any other model is refused.
      requiresCanonicalWorkspaceScope:
        rejected(validateThaiRagHandshake(withHandshake({ workspaceScopeModel: 'implicit' })), 'workspace-scope-model-mismatch') ? 1 : 0,
      // The compatibility range itself must include Unified's contract, not only the provider's.
      refusesUnusableRange:
        rejected(validateThaiRagHandshake(withHandshake({ compatibilityRange: { min: '0.9', max: '0.9' } })), 'compatibility-range-invalid')
          // A bound that does not parse is refused, not read as version zero.
          && rejected(validateThaiRagHandshake(withHandshake({ compatibilityRange: { min: 'banana', max: '1.x' } })), 'compatibility-range-invalid')
          && rejected(validateThaiRagHandshake(withHandshake({ compatibilityRange: { min: '1.0', max: 'banana' } })), 'compatibility-range-invalid')
          // The maximum is inclusive: a range ending exactly at Unified's contract is still usable.
          && accepted(validateThaiRagHandshake(withHandshake({ compatibilityRange: { min: '1.0', max: '1.0' } })))
          ? 1
          : 0,
      // ---- health gates inside the handshake --------------------------------------------------
      // `unavailable` is terminal, and an unknown state is not silently treated as ready.
      refusesUnavailableHealth:
        rejected(validateThaiRagHandshake(withHandshake({ health: 'unavailable' })), 'health-unavailable')
          && rejected(validateThaiRagHandshake(withHandshake({ health: 'starting' })), 'health-degraded')
          // Every state that is not `ready` or `degraded` is refused, including `stopping`.
          && rejected(validateThaiRagHandshake(withHandshake({ health: 'stopping' })), 'health-degraded')
          ? 1
          : 0,
      // Degraded without component detail cannot prove native capabilities are present.
      refusesDegradedWithoutComponents:
        rejected(validateThaiRagHandshake(withHandshake({ health: 'degraded' })), 'health-degraded') ? 1 : 0,
      // Degraded with all native components present is admissible when nothing is disallowed.
      acceptsDegradedWithNativeCapabilities:
        accepted(validateThaiRagHandshake(withHandshake({ health: 'degraded', components: components() }))) ? 1 : 0,
      // A missing native component is refused even when it is an allowed degradation: only the
      // three optional capabilities may be traded away, never worker/SQLite/FTS/lexical retrieval.
      refusesMissingNativeComponent: [
        ['workerReachable', false],
        ['sqliteAvailable', false],
        ['ftsAvailable', false],
        ['lexicalRetrievalAvailable', false],
      ].every(([field, value]) => rejected(
        validateThaiRagHandshake(withHandshake({ health: 'degraded', components: components({ [field]: value }) })),
        'health-degraded',
      )) ? 1 : 0,
      // Every optional capability is pinned the same way: absent without an allowance is refused,
      // absent with that exact allowance is admitted, and an allowance naming another one is not.
      pinsAllowedDegradedCapabilities: (() => {
        const optional = [
          ['vector_store', 'vectorStoreAvailable'],
          ['embedder', 'embedderAvailable'],
          ['semantic_retrieval', 'semanticRetrievalAvailable'],
        ];
        return optional.every(([capability, field]) => {
          const degraded = withHandshake({ health: 'degraded', components: components({ [field]: false }) });
          const other = optional.find(([name]) => name !== capability)[0];
          return rejected(validateThaiRagHandshake(degraded), 'health-degraded')
            && accepted(validateThaiRagHandshake(degraded, { allowedDegradedCapabilities: [capability] }))
            && rejected(
              validateThaiRagHandshake(degraded, { allowedDegradedCapabilities: [other] }),
              'health-degraded',
            );
        });
      })() ? 1 : 0,
      // ---- workspace and generation expectations ----------------------------------------------
      // A provider that names a workspace must also confirm it, and an expected workspace must match.
      pinsWorkspaceConfirmation:
        rejected(validateThaiRagHandshake(withHandshake({ workspaceReady: false })), 'workspace-scope-unavailable')
          && rejected(validateThaiRagHandshake(handshake, { workspaceId: '22222222-2222-4222-8222-222222222222' }), 'workspace-scope-unavailable')
          && accepted(validateThaiRagHandshake(handshake, { workspaceId: handshake.workspaceId }))
          ? 1
          : 0,
      // The caller's expected embedding index generation is enforced, not only the handshake's own.
      pinsExpectedGeneration:
        rejected(validateThaiRagHandshake(handshake, { embeddingIndexGeneration: 2 }), 'generation-drift')
          && accepted(validateThaiRagHandshake(handshake, { embeddingIndexGeneration: 1 }))
          ? 1
          : 0,
      // Generation metadata must agree with the contract, the embedding identity and the index
      // generation; an `unknown` index is the one tolerated value.
      pinsGenerationDrift:
        rejected(validateThaiRagHandshake(withGeneration({ contract: 'other' })), 'generation-drift')
          && rejected(validateThaiRagHandshake(withGeneration({ embedding: 'other' })), 'generation-drift')
          && rejected(validateThaiRagHandshake(withGeneration({ index: '2' })), 'generation-drift')
          && accepted(validateThaiRagHandshake(withGeneration({ index: 'unknown' })))
          ? 1
          : 0,
      // ---- embedding metadata -----------------------------------------------------------------
      // A dimension must be a positive safe integer; zero, negatives, fractions and NaN are invalid.
      refusesInvalidEmbeddingDimension:
        rejectedEarly(validateThaiRagHandshake(withEmbedding({ dimension: 0 })), 'embedding-metadata-invalid')
          && rejectedEarly(validateThaiRagHandshake(withEmbedding({ dimension: -768 })), 'embedding-metadata-invalid')
          && rejectedEarly(validateThaiRagHandshake(withEmbedding({ dimension: 768.5 })), 'embedding-metadata-invalid')
          && rejectedEarly(validateThaiRagHandshake(withEmbedding({ dimension: Number.NaN })), 'embedding-metadata-invalid')
          ? 1
          : 0,
      // A supported contract admits only its own dimension, so a different positive one is refused.
      refusesUnsupportedEmbeddingDimension:
        rejected(validateThaiRagHandshake(withEmbedding({ dimension: 1024 })), 'embedding-metadata-invalid') ? 1 : 0,
      // A present-but-blank preprocessing version is invalid, and a different one is refused when
      // the caller names the expected value.
      pinsPreprocessingVersion:
        rejectedEarly(validateThaiRagHandshake(withEmbedding({ preprocessingVersion: '   ' })), 'embedding-metadata-invalid')
          && rejected(
            validateThaiRagHandshake(handshake, { expectedPreprocessingVersion: '2' }),
            'embedding-metadata-invalid',
          )
          && accepted(validateThaiRagHandshake(handshake, { expectedPreprocessingVersion: '1' }))
          ? 1
          : 0,
      // The missing-preprocessing-version tolerance is opt-in and requires the field to be absent.
      pinsMissingPreprocessingVersionTolerance:
        rejected(
          validateThaiRagHandshake(withEmbedding({ preprocessingVersion: undefined })),
          'embedding-metadata-invalid',
        )
          && accepted(validateThaiRagHandshake(
            withEmbedding({ preprocessingVersion: undefined }),
            { allowMissingPreprocessingVersion: true },
          ))
          // The tolerance is for a missing field only: a present but wrong version is still refused
          // when the caller names the expected one.
          && rejected(
            validateThaiRagHandshake(handshake, {
              allowMissingPreprocessingVersion: true,
              expectedPreprocessingVersion: '2',
            }),
            'embedding-metadata-invalid',
          )
          ? 1
          : 0,
      // A model must name the same identity as its profile; a foreign model or a malformed digest
      // is refused, and a `:latest` profile tag is normalised rather than refused.
      pinsEmbeddingIdentity:
        rejectedEarly(validateThaiRagHandshake(withEmbedding({ model: 'nomic-embed-text-v2-moe@sha256:' + DIGEST })), 'embedding-metadata-invalid')
          && rejectedEarly(validateThaiRagHandshake(withEmbedding({ model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:${'z'.repeat(64)}` })), 'embedding-metadata-invalid')
          // A digest is exactly 64 hex characters: 63 is malformed, not a short digest.
          && rejectedEarly(validateThaiRagHandshake(withEmbedding({ model: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:${'a'.repeat(63)}` })), 'embedding-metadata-invalid')
          && (() => {
            const tagged = validateThaiRagHandshake(withEmbedding({
              profile: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}:latest`,
            }));
            return tagged.ok === true
              && tagged.value.embedding.profile === THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE
              && tagged.value.generation.embedding === THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE;
          })()
          ? 1
          : 0,
      // An attested deployment identity supersedes the caller's expected profile and model, while a
      // legacy handshake still enforces the expected profile and admits the matching legacy one.
      pinsExpectedEmbeddingIdentity: (() => {
        const legacy = withHandshake({
          contractVersion: '0.9',
          legacyAdapter: THAI_RAG_PRODUCTION_BRIDGE,
          embedding: {
            profile: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest`,
            model: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest`,
            dimension: 768,
            preprocessingVersion: THAI_RAG_EMBEDDING_PREPROCESSING_VERSION,
          },
          generation: { ...handshake.generation, embedding: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest` },
        });
        return accepted(validateThaiRagHandshake(handshake, { expectedEmbeddingProfile: 'other-profile' }))
          && accepted(validateThaiRagHandshake(handshake, { expectedEmbeddingProfile: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}:latest` }))
          && accepted(validateThaiRagHandshake(handshake, { expectedEmbeddingModel: 'other-model' }))
          // A contract version inside the declared range but absent from the attestation table still
          // enforces the caller's expected model, so the identity matcher cannot be forced open.
          && rejected(
            validateThaiRagHandshake(withHandshake({ contractVersion: '1.5' }), { expectedEmbeddingModel: 'other-model' }),
            'embedding-metadata-invalid',
          )
          && accepted(
            validateThaiRagHandshake(withHandshake({ contractVersion: '1.5' }), {
              expectedEmbeddingModel: `${THAI_RAG_DEPLOYMENT_EMBEDDING_PROFILE}@sha256:${DIGEST}`,
            }),
          )
          && rejected(
            validateThaiRagHandshake(legacy, { allowLegacyAdapter: true, expectedEmbeddingProfile: 'other-profile' }),
            'embedding-metadata-invalid',
          )
          && accepted(validateThaiRagHandshake(legacy, {
            allowLegacyAdapter: true,
            expectedEmbeddingProfile: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest`,
          }));
      })() ? 1 : 0,
      // A pre-1.0 provider is admitted only through the named adapter and only when the caller opts
      // in; the legacy embedding profile is then accepted instead of the current one.
      pinsLegacyAdapter: (() => {
        const legacy = withHandshake({
          contractVersion: '0.9',
          legacyAdapter: THAI_RAG_PRODUCTION_BRIDGE,
          embedding: {
            profile: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest`,
            model: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest`,
            dimension: 768,
            preprocessingVersion: THAI_RAG_EMBEDDING_PREPROCESSING_VERSION,
          },
          generation: { ...handshake.generation, embedding: `${THAI_RAG_LEGACY_EMBEDDING_PROFILE}:latest` },
        });
        return rejected(validateThaiRagHandshake(legacy), 'contract-version-mismatch')
          && accepted(validateThaiRagHandshake(legacy, { allowLegacyAdapter: true }))
          && rejected(
            validateThaiRagHandshake(withHandshake({ contractVersion: '0.8', legacyAdapter: THAI_RAG_PRODUCTION_BRIDGE }), { allowLegacyAdapter: true }),
            'contract-version-mismatch',
          )
          // The adapter must be a named one: a bogus name and a missing name are both refusals even
          // with the caller's opt-in, so the lookup cannot fall back to any table row.
          && rejected(
            validateThaiRagHandshake(withHandshake({ contractVersion: '0.9', legacyAdapter: 'bogus-bridge-name' }), { allowLegacyAdapter: true }),
            'contract-version-mismatch',
          )
          && rejected(
            validateThaiRagHandshake(withHandshake({ contractVersion: '0.9', legacyAdapter: undefined }), { allowLegacyAdapter: true }),
            'contract-version-mismatch',
          );
      })() ? 1 : 0,
      // ---- payload reader ---------------------------------------------------------------------
      // The snake_case payload becomes the camelCase handshake, and both the `data` envelope and a
      // nested `data.data` envelope read the same handshake.
      parsesHandshakePayload: (() => {
        const direct = parseThaiRagHandshakePayload(payload);
        const enveloped = parseThaiRagHandshakePayload({ data: payload });
        const nested = parseThaiRagHandshakePayload({ data: { data: payload } });
        return direct.ok === true
          && same(direct.value, handshake)
          && enveloped.ok === true
          && same(enveloped.value, handshake)
          && nested.ok === true
          && same(nested.value, handshake);
      })() ? 1 : 0,
      // Optional payload fields are carried through exactly when present, never as `undefined` keys.
      pinsPayloadOptionalFields: (() => {
        const minimal = parseThaiRagHandshakePayload(withPayload({
          workspace_id: undefined,
          workspace_ready: undefined,
          degraded_reasons: undefined,
          revision_manifest: undefined,
          expected_hash_fence: undefined,
          legacy_adapter: undefined,
        }));
        const full = parseThaiRagHandshakePayload(withPayload({
          degraded_reasons: ['embedder'],
          revision_manifest: true,
          expected_hash_fence: false,
          legacy_adapter: THAI_RAG_PRODUCTION_BRIDGE,
        }));
        // A wrongly typed optional field is dropped, not carried through as its raw value: the
        // handshake never holds a number where a workspace id or bridge name belongs. The flags that
        // are type-gated refuse outright instead, so only the ungated ones are fixture-able here.
        const wronglyTyped = parseThaiRagHandshakePayload(withPayload({
          workspace_id: 42,
          workspace_ready: 'yes',
          legacy_adapter: 7,
        }));
        return minimal.ok === true
          && !('workspaceId' in minimal.value)
          && !('workspaceReady' in minimal.value)
          && !('degradedReasons' in minimal.value)
          && !('revisionManifest' in minimal.value)
          && !('expectedHashFence' in minimal.value)
          && !('legacyAdapter' in minimal.value)
          && wronglyTyped.ok === true
          && !('workspaceId' in wronglyTyped.value)
          && !('workspaceReady' in wronglyTyped.value)
          && !('legacyAdapter' in wronglyTyped.value)
          && full.ok === true
          && same(full.value.degradedReasons, ['embedder'])
          && full.value.revisionManifest === true
          && full.value.expectedHashFence === false
          && full.value.legacyAdapter === THAI_RAG_PRODUCTION_BRIDGE;
      })() ? 1 : 0,
      // Every malformed payload shape is a single CONFLICT refusal, not a partial handshake.
      refusesMalformedPayload: malformedPayloads.every(([, value]) => (() => {
        const result = parseThaiRagHandshakePayload(value);
        return result.ok === false
          && result.error.code === 'CONFLICT'
          && result.error.recoverable === true
          && result.error.details?.reason === 'malformed-handshake';
      })()) ? 1 : 0,
      // Component detail is parsed only when every field has its exact type; each clause is pinned
      // by dropping that field's type check, which would otherwise admit a truthy string.
      pinsPayloadComponents: (() => {
        const parsed = parseThaiRagHandshakePayload(withPayload({
          components: {
            worker_reachable: true,
            sqlite_available: true,
            fts_available: true,
            vector_store_available: false,
            embedder_available: true,
            lexical_retrieval_available: true,
            semantic_retrieval_available: false,
            active_jobs: ['job-1'],
          },
        }));
        if (!(parsed.ok === true && same(parsed.value.components, components({
          vectorStoreAvailable: false,
          semanticRetrievalAvailable: false,
          activeJobs: ['job-1'],
        })))) return 0;
        const complete = {
          worker_reachable: true,
          sqlite_available: true,
          fts_available: true,
          vector_store_available: true,
          embedder_available: true,
          lexical_retrieval_available: true,
          semantic_retrieval_available: true,
          active_jobs: [],
        };
        const wrongTypes = [
          ['worker_reachable', 'yes'],
          ['sqlite_available', 1],
          ['fts_available', 'true'],
          ['vector_store_available', 'yes'],
          ['embedder_available', 1],
          ['lexical_retrieval_available', null],
          ['semantic_retrieval_available', 1],
          ['active_jobs', 'job-1'],
          ['active_jobs', [1]],
        ];
        return wrongTypes.every(([field, value]) => {
          const result = parseThaiRagHandshakePayload(withPayload({ components: { ...complete, [field]: value } }));
          return result.ok === true && result.value.components === undefined;
        });
      })() ? 1 : 0,
      // ---- error vocabulary -------------------------------------------------------------------
      // Every mapped code resolves to its Unified code, and the vocabulary is closed: an unknown
      // code, including a prototype name, maps to CONFLICT and is not recognised.
      pinsErrorVocabulary: (() => {
        const expected = {
          invalid_input: 'INVALID_INPUT',
          workspace_scope_required: 'INVALID_INPUT',
          scope_denied: 'PERMISSION_DENIED',
          permission_denied: 'PERMISSION_DENIED',
          workspace_not_found: 'FILE_NOT_FOUND',
          file_not_found: 'FILE_NOT_FOUND',
          index_job_not_found: 'FILE_NOT_FOUND',
          memory_not_found: 'FILE_NOT_FOUND',
          storage_unavailable: 'CONFLICT',
          lexical_retrieval_unavailable: 'CONFLICT',
          vector_retrieval_degraded: 'CONFLICT',
          memory_reconciliation_pending: 'CONFLICT',
          embedding_unavailable: 'CONFLICT',
          stale_index: 'CONFLICT',
          incompatible_index: 'CONFLICT',
          indexing_conflict: 'CONFLICT',
          cancellation: 'CONFLICT',
          internal_failure: 'CONFLICT',
        };
        return Object.entries(expected).every(([code, mapped]) => mapThaiRagProviderErrorCode(code) === mapped
          && isThaiRagProviderErrorCode(code) === true)
          && mapThaiRagProviderErrorCode('unknown_code') === 'CONFLICT'
          && isThaiRagProviderErrorCode('unknown_code') === false;
      })() ? 1 : 0,
      // Prototype names are not codes: a lookup table with inherited keys would return a function.
      refusesPrototypeErrorCodes:
        ['constructor', '__proto__', 'toString', 'hasOwnProperty'].every((code) => mapThaiRagProviderErrorCode(code) === 'CONFLICT'
          && isThaiRagProviderErrorCode(code) === false) ? 1 : 0,
    },
    direction: Object.fromEntries([
      'followsLifecycleTransitions',
      'refusesSkippedTransitions',
      'pinsLifecycleTransitionTable',
      'reportsTransitionRefusal',
      'createsStoppedHealth',
      'pinsHealthReadiness',
      'requiresMatchingGeneration',
      'refusesInvalidGeneration',
      'acceptsCompatibleHandshake',
      'acceptsMinorInRange',
      'refusesContractVersionOutOfRange',
      'refusesForeignProvider',
      'refusesUnknownFingerprint',
      'pinsFingerprintJobContract',
      'requiresAttestedCapabilities',
      'pinsConstraintResolutionContract',
      'requiresCanonicalWorkspaceScope',
      'refusesUnusableRange',
      'refusesUnavailableHealth',
      'refusesDegradedWithoutComponents',
      'acceptsDegradedWithNativeCapabilities',
      'refusesMissingNativeComponent',
      'pinsAllowedDegradedCapabilities',
      'pinsWorkspaceConfirmation',
      'pinsExpectedGeneration',
      'pinsGenerationDrift',
      'refusesInvalidEmbeddingDimension',
      'refusesUnsupportedEmbeddingDimension',
      'pinsPreprocessingVersion',
      'pinsMissingPreprocessingVersionTolerance',
      'pinsEmbeddingIdentity',
      'pinsExpectedEmbeddingIdentity',
      'pinsLegacyAdapter',
      'parsesHandshakePayload',
      'pinsPayloadOptionalFields',
      'refusesMalformedPayload',
      'pinsPayloadComponents',
      'pinsErrorVocabulary',
      'refusesPrototypeErrorCodes',
    ].map((metric) => [metric, 'higher'])),
  };
}
