import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { appError, err, ok, type Result } from '@unified-mpc/domain';
import {
  resolveThaiRagWorkspaceNamespace,
  type CanonicalWorkspaceId,
  type ThaiRagWorkspaceNamespace,
} from './canonical-workspace.js';

export type ThaiRagWorkspaceLifecycle =
  | 'active'
  | 'archived-retained'
  | 'temporary-expired'
  | 'orphan-candidate'
  | 'purge-eligible';

export interface ThaiRagIndexGeneration {
  readonly providerSchemaVersion: number;
  /**
   * The embedding identity, when the provider has a vector channel at all.
   *
   * Both fields are absent for a lexical-only provider: FTS5 plus the source
   * manifest is the whole index and no embedding backend is required. Source
   * and lexical freshness never read these fields; only the optional vector
   * channel does. A half-specified pair is refused rather than guessed.
   */
  readonly embeddingModel?: string;
  readonly embeddingDimension?: number;
  readonly chunkingVersion: number;
  readonly indexGeneration: number;
  readonly migrationGeneration: number;
}

const INVALID_GENERATION_SHAPE_MESSAGE = 'Thai-RAG index generation must be a plain object';
const INVALID_GENERATION_LEXICAL_MESSAGE = 'Thai-RAG index generation lexical fields must be integers';
const INVALID_GENERATION_VECTOR_MESSAGE = 'Thai-RAG index generation embedding fields must be absent, or a non-blank string model with a positive integer dimension';

/**
 * A generation change split into the channel that owns freshness and the
 * optional one that must not own it.
 */
export interface ThaiRagGenerationDrift {
  readonly lexicalReindexRequired: boolean;
  readonly vectorRebuildRequired: boolean;
}

export interface ThaiRagWorkspaceManifest {
  readonly workspaceId: CanonicalWorkspaceId;
  readonly namespace: ThaiRagWorkspaceNamespace;
  readonly lifecycle: ThaiRagWorkspaceLifecycle;
  readonly generation: ThaiRagIndexGeneration;
  readonly reindexRequired: boolean;
  /** True when only the optional vector channel changed; source freshness is unaffected. */
  readonly vectorsNeedRebuild: boolean;
  readonly purgeEligible: boolean;
  readonly temporary: boolean;
  readonly expiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThaiRagWorkspaceManifestOptions {
  readonly temporary?: boolean;
  readonly expiresAt?: string;
}

interface StoredManifest {
  readonly workspaceId: string;
  readonly lifecycle: ThaiRagWorkspaceLifecycle;
  readonly generation: ThaiRagIndexGeneration;
  readonly reindexRequired: boolean;
  readonly vectorsNeedRebuild: boolean;
  readonly purgeEligible: boolean;
  readonly temporary: boolean;
  readonly expiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class ThaiRagWorkspaceManifestStore {
  private readonly now: () => Date;

  public constructor(
    private readonly dataRoot: string,
    options: { readonly now?: () => Date } = {},
  ) {
    this.now = options.now ?? ((): Date => new Date());
  }

  public async ensure(
    workspaceId: string,
    generation: ThaiRagIndexGeneration,
    options: ThaiRagWorkspaceManifestOptions = {},
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    const existing = await this.get(workspaceId);
    if (!existing.ok) return existing;
    if (existing.value !== null) return ok(existing.value);

    const namespace = resolveThaiRagWorkspaceNamespace(this.dataRoot, workspaceId);
    if (!namespace.ok) return namespace;
    const now = this.now().toISOString();
    const stored: StoredManifest = {
      workspaceId: namespace.value.workspaceId,
      lifecycle: 'active',
      generation,
      reindexRequired: false,
      vectorsNeedRebuild: false,
      purgeEligible: false,
      temporary: options.temporary === true,
      ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
      createdAt: now,
      updatedAt: now,
    };
    return this.persist(namespace.value, stored);
  }

  public async get(workspaceId: string): Promise<Result<ThaiRagWorkspaceManifest | null>> {
    const namespace = resolveThaiRagWorkspaceNamespace(this.dataRoot, workspaceId);
    if (!namespace.ok) return namespace;
    try {
      const parsed: unknown = JSON.parse(await readFile(namespace.value.manifest, 'utf8'));
      const stored = parseStoredManifest(parsed, namespace.value.workspaceId);
      if (stored === null) return err(appError('CONFLICT', 'Thai-RAG workspace manifest is invalid or belongs to another workspace', true));
      return ok(withNamespace(stored, namespace.value));
    } catch (error: unknown) {
      if (isNodeError(error) && error.code === 'ENOENT') return ok(null);
      return err(appError('INTERNAL_ERROR', 'Unable to read Thai-RAG workspace manifest', true));
    }
  }

  public async archive(workspaceId: string): Promise<Result<ThaiRagWorkspaceManifest>> {
    return this.update(workspaceId, (stored) => ({
      ...stored,
      lifecycle: 'archived-retained',
      purgeEligible: false,
    }));
  }

  /**
   * Re-activate an archived workspace at `generation`.
   *
   * A pending flag is **preserved** unless the caller asserts the work happened: a restore that
   * only changes one channel cannot prove the other was rebuilt. `reindexCompleted: true` clears
   * `reindexRequired`; `vectorsRebuilt: true` clears `vectorsNeedRebuild`.
   */
  public async restore(
    workspaceId: string,
    generation: ThaiRagIndexGeneration,
    options: { readonly reindexCompleted?: boolean; readonly vectorsRebuilt?: boolean } = {},
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    // Before the transform reads it: an untyped caller can pass null, and `classifyGenerationDrift`
    // would dereference it and throw out of a `Result`-returning method.
    const refusal = generationRefusal(generation);
    if (refusal !== null) return err(appError('INVALID_INPUT', refusal));
    return this.update(workspaceId, (stored) => {
      const drift = classifyGenerationDrift(stored.generation, generation);
      return {
        ...stored,
        lifecycle: 'active',
        generation,
        reindexRequired: options.reindexCompleted === true
          ? false
          : stored.reindexRequired || drift.lexicalReindexRequired,
        vectorsNeedRebuild: options.vectorsRebuilt === true
          ? false
          : stored.vectorsNeedRebuild || drift.vectorRebuildRequired,
        purgeEligible: false,
      };
    });
  }

  public async reconcile(
    workspaceId: string,
    observation: { readonly filesystemPresent: boolean },
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    return this.update(workspaceId, (stored) => {
      if (stored.purgeEligible) return stored;
      if (stored.temporary && isExpired(stored.expiresAt, this.now())) {
        return { ...stored, lifecycle: 'temporary-expired', purgeEligible: false };
      }
      if (!observation.filesystemPresent && stored.lifecycle === 'active') {
        return { ...stored, lifecycle: 'orphan-candidate', purgeEligible: false };
      }
      return stored;
    });
  }

  public async authorizePurge(
    workspaceId: string,
    authorization: { readonly explicit: boolean },
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    if (!authorization.explicit) {
      return err(appError('PERMISSION_DENIED', 'Permanent Thai-RAG purge eligibility requires explicit authorization'));
    }
    return this.update(workspaceId, (stored) => ({
      ...stored,
      lifecycle: 'purge-eligible',
      purgeEligible: true,
    }));
  }

  private async update(
    workspaceId: string,
    transform: (stored: StoredManifest) => StoredManifest,
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    const existing = await this.get(workspaceId);
    if (!existing.ok) return existing;
    if (existing.value === null) return err(appError('WORKSPACE_NOT_FOUND', 'Thai-RAG workspace manifest was not found', true));
    const stored = toStored(existing.value);
    return this.persist(existing.value.namespace, {
      ...transform(stored),
      updatedAt: this.now().toISOString(),
    });
  }

  private async persist(
    namespace: ThaiRagWorkspaceNamespace,
    stored: StoredManifest,
  ): Promise<Result<ThaiRagWorkspaceManifest>> {
    // Validated on the write path too. Embedding fields are optional as a pair, so a half-specified
    // generation type-checks; writing it would produce a manifest that every later `get` refuses,
    // and `ensure` cannot repair it because it reads first. Refuse before the bytes exist.
    const refusal = generationRefusal(stored.generation);
    if (refusal !== null) return err(appError('INVALID_INPUT', refusal));
    try {
      await mkdir(namespace.root, { recursive: true });
      const temporaryPath = `${namespace.manifest}.tmp-${process.pid}-${randomUUID()}`;
      await writeFile(temporaryPath, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryPath, namespace.manifest);
      return ok(withNamespace(stored, namespace));
    } catch {
      return err(appError('INTERNAL_ERROR', 'Unable to persist Thai-RAG workspace manifest', true));
    }
  }
}

/**
 * The lexical channel owns freshness: these fields decide whether the stored
 * FTS5 index and source manifest can serve the incoming generation. Embedding
 * identity is deliberately absent — a vector change must not reindex sources.
 */
export function isLexicalGenerationCompatible(a: ThaiRagIndexGeneration, b: ThaiRagIndexGeneration): boolean {
  return a.providerSchemaVersion === b.providerSchemaVersion
    && a.chunkingVersion === b.chunkingVersion
    && a.indexGeneration === b.indexGeneration
    && a.migrationGeneration === b.migrationGeneration;
}

/**
 * The optional vector channel. Absent on both sides is compatible (a
 * lexical-only provider); present on one side only is a rebuild, never a
 * reindex.
 */
export function isVectorGenerationCompatible(a: ThaiRagIndexGeneration, b: ThaiRagIndexGeneration): boolean {
  // Trimmed on both sides: the validator already treats surrounding whitespace as insignificant,
  // so a padded and an unpadded name are the same identity and must not claim a rebuild.
  return (a.embeddingModel ?? '').trim() === (b.embeddingModel ?? '').trim()
    && a.embeddingDimension === b.embeddingDimension;
}

/** Identical in every channel. Callers that need both verdicts use `classifyGenerationDrift`. */
export function isGenerationCompatible(a: ThaiRagIndexGeneration, b: ThaiRagIndexGeneration): boolean {
  return isLexicalGenerationCompatible(a, b) && isVectorGenerationCompatible(a, b);
}

export function classifyGenerationDrift(
  stored: ThaiRagIndexGeneration,
  incoming: ThaiRagIndexGeneration,
): ThaiRagGenerationDrift {
  return {
    lexicalReindexRequired: !isLexicalGenerationCompatible(stored, incoming),
    vectorRebuildRequired: !isVectorGenerationCompatible(stored, incoming),
  };
}

function withNamespace(stored: StoredManifest, namespace: ThaiRagWorkspaceNamespace): ThaiRagWorkspaceManifest {
  return { ...stored, workspaceId: namespace.workspaceId, namespace };
}

function toStored(manifest: ThaiRagWorkspaceManifest): StoredManifest {
  return {
    workspaceId: manifest.workspaceId,
    lifecycle: manifest.lifecycle,
    generation: manifest.generation,
    reindexRequired: manifest.reindexRequired,
    vectorsNeedRebuild: manifest.vectorsNeedRebuild,
    purgeEligible: manifest.purgeEligible,
    temporary: manifest.temporary,
    ...(manifest.expiresAt === undefined ? {} : { expiresAt: manifest.expiresAt }),
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
  };
}

function parseStoredManifest(value: unknown, workspaceId: CanonicalWorkspaceId): StoredManifest | null {
  if (!isRecord(value)
    || value.workspaceId !== workspaceId
    || !isLifecycle(value.lifecycle)
    || !isGeneration(value.generation)
    || typeof value.reindexRequired !== 'boolean'
    || (value.vectorsNeedRebuild !== undefined && typeof value.vectorsNeedRebuild !== 'boolean')
    || typeof value.purgeEligible !== 'boolean'
    || typeof value.temporary !== 'boolean'
    || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string'
    || (value.expiresAt !== undefined && typeof value.expiresAt !== 'string')) return null;
  return {
    workspaceId,
    lifecycle: value.lifecycle,
    generation: value.generation,
    reindexRequired: value.reindexRequired,
    // Pre-slice-24 manifests have no flag; absence is "not recorded", not "rebuild".
    vectorsNeedRebuild: value.vectorsNeedRebuild ?? false,
    purgeEligible: value.purgeEligible,
    temporary: value.temporary,
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function isGeneration(value: unknown): value is ThaiRagIndexGeneration {
  return generationRefusal(value) === null;
}

/**
 * Why this value is not a generation, or `null` when it is one.
 *
 * Three causes, three messages: a non-record, a non-integer lexical field, and a malformed
 * embedding pair are different mistakes, and the `Result` carries no other diagnostic.
 */
function generationRefusal(value: unknown): string | null {
  if (!isRecord(value)) return INVALID_GENERATION_SHAPE_MESSAGE;
  if (!Number.isInteger(value.providerSchemaVersion)
    || !Number.isInteger(value.chunkingVersion)
    || !Number.isInteger(value.indexGeneration)
    || !Number.isInteger(value.migrationGeneration)) {
    return INVALID_GENERATION_LEXICAL_MESSAGE;
  }
  return isVectorChannel(value.embeddingModel, value.embeddingDimension)
    ? null
    : INVALID_GENERATION_VECTOR_MESSAGE;
}

/** Both absent (lexical-only) or both well formed; a half-specified pair is neither. */
function isVectorChannel(model: unknown, dimension: unknown): boolean {
  if (model === undefined && dimension === undefined) return true;
  return typeof model === 'string'
    && model.trim().length > 0
    && Number.isInteger(dimension)
    && (dimension as number) > 0;
}

function isLifecycle(value: unknown): value is ThaiRagWorkspaceLifecycle {
  return value === 'active'
    || value === 'archived-retained'
    || value === 'temporary-expired'
    || value === 'orphan-candidate'
    || value === 'purge-eligible';
}

function isExpired(expiresAt: string | undefined, now: Date): boolean {
  if (expiresAt === undefined) return false;
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires <= now.getTime();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}
