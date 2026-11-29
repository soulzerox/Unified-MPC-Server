import { describe, expect, it } from 'vitest';

import {
  buildIndexHandoffRequest,
  INDEX_HANDOFF_CONTRACT_VERSION,
  verifyIndexHandoffPublication,
  type IndexHandoffRequest,
} from './index-handoff.js';
import { structuralGenerationId } from './structural-record-store.js';

const identity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
} as const;

const generationId = structuralGenerationId(identity);
const hashA = 'c'.repeat(64);
const hashB = 'd'.repeat(64);

function build(overrides: Partial<Parameters<typeof buildIndexHandoffRequest>[0]> = {}): IndexHandoffRequest {
  const result = buildIndexHandoffRequest({
    identity,
    fingerprints: [
      { path: 'src/b.ts', fingerprint: `sha256:${hashB}` },
      { path: 'src/a.ts', fingerprint: `sha256:${hashA}` },
    ],
    ...overrides,
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function publication(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    // The provider's own opaque index-generation name, not this build's evidence id: the fixtures
    // in the vendored corpus publish `gen-8`.
    generation_id: 'gen-8',
    source_identity: identity,
    ...overrides,
  };
}

describe('index handoff request', () => {
  it('fences the generation with bare hashes and the manifest the identity names', async () => {
    const request = build();
    expect(request.version).toBe(INDEX_HANDOFF_CONTRACT_VERSION);
    expect(request.generationId).toBe(generationId);
    expect(request.manifestId).toBe('manifest');
    // Bare hex, not `sha256:<hex>`: the provider's `sha256` definition is the bare form, so the
    // same bytes have one spelling on both sides.
    expect(request.expectedPaths).toEqual({ 'src/a.ts': hashA, 'src/b.ts': hashB });
    expect(request.deletedPaths).toEqual([]);
  });

  it('pins the handoff version as a literal', async () => {
    // A consumer in another language reads this number from the doc; changing it silently would
    // make an old request look current.
    expect(INDEX_HANDOFF_CONTRACT_VERSION).toBe(1);
  });

  it('refuses a generation id the identity does not produce', async () => {
    expect(buildIndexHandoffRequest({
      identity,
      fingerprints: [],
      generationId: `sha256:${'0'.repeat(64)}`,
    })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a fingerprint it did not write', async () => {
    for (const fingerprint of ['abc', `sha1:${hashA}`, `${hashA}`, `sha256:${'A'.repeat(64)}`]) {
      expect(buildIndexHandoffRequest({
        identity,
        fingerprints: [{ path: 'src/a.ts', fingerprint }],
      }), fingerprint).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a path that is not repo-relative', async () => {
    for (const path of ['/abs.ts', '../out.ts', 'src/../out.ts', 'src\\a.ts', 'C:/a.ts', '', ' ', '\t', 'a\nb', 'a\rb']) {
      expect(buildIndexHandoffRequest({
        identity,
        fingerprints: [{ path, fingerprint: `sha256:${hashA}` }],
      }), path).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a path that is both fenced and deleted, and a duplicate path', async () => {
    const fingerprints = [{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }];
    expect(buildIndexHandoffRequest({ identity, fingerprints, deletedPaths: ['src/a.ts'] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(buildIndexHandoffRequest({ identity, fingerprints: [...fingerprints, ...fingerprints] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('fences a path named constructor, which `in` would have read off the prototype', async () => {
    const request = build({
      fingerprints: [{ path: 'constructor', fingerprint: `sha256:${hashA}` }],
    });
    expect(Object.keys(request.expectedPaths)).toEqual(['constructor']);
    expect(request.expectedPaths['constructor']).toBe(hashA);
  });

  it('fences a path named __proto__, which a plain assignment would have dropped', async () => {
    // `expected['__proto__'] = hash` invokes the inherited setter and creates no own property, so
    // the fence would silently omit a root file with that name.
    const request = build({
      fingerprints: [{ path: '__proto__', fingerprint: `sha256:${hashA}` }],
    });
    expect(Object.hasOwn(request.expectedPaths, '__proto__')).toBe(true);
    expect(request.expectedPaths['__proto__']).toBe(hashA);
    expect(verifyIndexHandoffPublication(request, publication({ deleted_paths: ['__proto__'] })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses hand-built input instead of throwing on it', async () => {
    const cases: unknown[] = [
      null,
      undefined,
      { identity, fingerprints: null },
      { identity, fingerprints: 'src/a.ts' },
      { identity, fingerprints: [null] },
      { identity, fingerprints: [{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }], deletedPaths: 'abc' },
    ];
    for (const input of cases) {
      expect(
        buildIndexHandoffRequest(input as Parameters<typeof buildIndexHandoffRequest>[0]),
        JSON.stringify(input),
      ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('reads the fingerprints list once, so a getter cannot make it throw', async () => {
    let reads = 0;
    const shifty = {
      identity,
      get fingerprints(): unknown {
        reads += 1;
        return reads === 1
          ? [{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }]
          : null;
      },
    };
    const result = buildIndexHandoffRequest(shifty as Parameters<typeof buildIndexHandoffRequest>[0]);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.expectedPaths).toEqual({ 'src/a.ts': hashA });
    expect(reads).toBe(1);
  });

  it('names a refused value without serializing it', async () => {
    // `JSON.stringify` throws on a BigInt or a circular object; a refusal has to stay a `Result`,
    // so the message names the type instead of serializing the value.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const cases: unknown[] = [
      { identity, fingerprints: [], deletedPaths: [10n] },
      { identity, fingerprints: [], deletedPaths: [circular] },
      { identity, fingerprints: [{ path: 10n, fingerprint: `sha256:${hashA}` }] },
      { identity, fingerprints: [{ path: circular, fingerprint: `sha256:${hashA}` }] },
    ];
    for (const input of cases) {
      expect(buildIndexHandoffRequest(input as Parameters<typeof buildIndexHandoffRequest>[0]))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses an identity it cannot snapshot', async () => {
    expect(buildIndexHandoffRequest({
      identity: { ...identity, tree_oid: '' },
      fingerprints: [],
    })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('index handoff request bounds', () => {
  it('bounds the deleted-path and fingerprint lists it iterates', async () => {
    for (const length of [-1, 1.5, '1']) {
      const broken = (items: unknown[]): unknown[] =>
        new Proxy(items, {
          get(target, property, receiver): unknown {
            if (property === 'length') return length;
            return Reflect.get(target, property, receiver);
          },
        });
      // `fingerprints: []` so the request is otherwise well formed: without the length guard this
      // call would succeed with an empty removal list, under-declaring what the provider keeps.
      const removals = buildIndexHandoffRequest({
        identity,
        deletedPaths: broken(['src/old.ts']) as string[],
        fingerprints: [],
      });
      expect(removals.ok).toBe(false);
      expect(removals.ok ? '' : removals.error.message).toMatch(/deleted_paths must have a valid length/);
      expect(buildIndexHandoffRequest({
        identity,
        fingerprints: broken([{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }]) as { path: string; fingerprint: string }[],
      })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses a list above the reported-path ceiling instead of truncating it', async () => {
    // A real array whose `length` lies: a plain `{ length }` object would be refused earlier by
    // the array check, and would never reach the ceiling guard this test is about.
    const aboveCeiling = <T>(items: T[]): T[] =>
      new Proxy(items, {
        get(target, property, receiver): unknown {
          if (property === 'length') return 10_001;
          return Reflect.get(target, property, receiver);
        },
      });
    // The message is the assertion: without the ceiling guard these lists would be refused
    // later for a different reason (a missing entry), so a bare code check would stay green.
    const deleted = buildIndexHandoffRequest({ identity, deletedPaths: aboveCeiling(['src/old.ts']) });
    expect(deleted.ok).toBe(false);
    expect(deleted.ok ? '' : deleted.error.message).toMatch(/deleted_paths reports more than 10000 paths/);
    const fenced = buildIndexHandoffRequest({
      identity,
      fingerprints: aboveCeiling([{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }]),
    });
    expect(fenced.ok).toBe(false);
    expect(fenced.ok ? '' : fenced.error.message).toMatch(/fingerprints reports more than 10000 paths/);
  });

  it('does not honour a custom iterator on either request list', async () => {
    const withEndlessIterator = <T>(items: T[]): T[] => {
      Object.defineProperty(items, Symbol.iterator, {
        value: function* (): Generator<never> {
          for (;;) yield undefined as never;
        },
      });
      return items;
    };
    const request = buildIndexHandoffRequest({
      identity,
      deletedPaths: withEndlessIterator(['src/old.ts']),
      fingerprints: withEndlessIterator([{ path: 'src/a.ts', fingerprint: `sha256:${hashA}` }]),
    });
    expect(request.ok, request.ok ? '' : request.error.message).toBe(true);
  });
});

describe('index handoff publication', () => {
  it('bounds a reported list by the length it validated, not by a second read', async () => {
    // `slice` re-reads `length`; the end index is what bounds the work, so a Proxy whose `length`
    // grows after the check still yields the snapshot the check approved.
    const base = ['src/b.ts'];
    let reads = 0;
    const growing = new Proxy(base, {
      get(target, property, receiver): unknown {
        if (property === 'length') {
          reads += 1;
          return reads === 1 ? 1 : 1_000_000;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const result = verifyIndexHandoffPublication(build(), publication({ unfenced_paths: growing }));
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
  });

  it('refuses a reported list whose length is not a valid array length', async () => {
    for (const length of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
      const broken = new Proxy(['src/b.ts'], {
        get(target, property, receiver): unknown {
          if (property === 'length') return length;
          return Reflect.get(target, property, receiver);
        },
      });
      const result = verifyIndexHandoffPublication(build(), publication({ unfenced_paths: broken }));
      expect(result, String(length)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('copies a reported list without consulting its species constructor', async () => {
    // `Array.prototype.slice` builds its result with `ArraySpeciesCreate`; a hostile array can
    // answer with a constructor that throws, or with an object whose iterator is its own.
    const hostile = ['src/b.ts'];
    Object.defineProperty(hostile, 'constructor', {
      value: {
        [Symbol.species]: function Hostile(): never {
          throw new Error('the species constructor must not be consulted');
        },
      },
    });
    const result = verifyIndexHandoffPublication(build(), publication({ unfenced_paths: hostile }));
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
  });

  it('snapshots a reported path list, so an accessor cannot answer twice', async () => {
    const request = build();
    const list = ['src/b.ts'];
    let reads = 0;
    Object.defineProperty(list, 0, {
      get(): string {
        reads += 1;
        return reads === 1 ? 'src/b.ts' : 'src/a.ts';
      },
      enumerable: true,
    });
    const result = verifyIndexHandoffPublication(request, publication({ unfenced_paths: list }));
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
    expect(reads).toBe(1);
  });

  it('accepts the generation it handed off and returns a snapshot, not the caller object', async () => {
    const request = build();
    // A copy, so mutating it cannot poison the module-level fixtures the other tests derive from.
    const returned = publication({ source_identity: { ...identity } });
    const result = verifyIndexHandoffPublication(request, returned);
    if (!result.ok || result.value === undefined) throw new Error(result.ok ? 'no receipt' : result.error.message);
    expect(result.value.generationId).toBe(generationId);
    expect(result.value.providerGenerationId).toBe('gen-8');
    expect(result.value.manifestId).toBe('manifest');
    expect(result.value.sourceIdentity).toEqual(identity);

    (returned.source_identity as Record<string, string>).tree_oid = 'e'.repeat(40);
    expect(result.value.sourceIdentity.tree_oid).toBe(identity.tree_oid);
  });

  it('refuses a publication that did not name a generation', async () => {
    const request = build();
    for (const value of [undefined, '', 42]) {
      expect(verifyIndexHandoffPublication(request, publication({ generation_id: value })))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(verifyIndexHandoffPublication(request, null))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('reads a cancelled publication as nothing published, not as a contract violation', async () => {
    // A cancelled run is a legitimate `code_index_publication_data` with `generation_id: null`.
    const request = build();
    const result = verifyIndexHandoffPublication(request, publication({
      generation_id: null,
      source_identity: null,
      cancelled: true,
    }));
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toBeUndefined();
  });

  it('refuses a run that published no generation without claiming a cancellation', async () => {
    // Otherwise a failed or malformed run reads as "nothing published".
    const request = build();
    for (const cancelled of [undefined, false, 'true']) {
      expect(verifyIndexHandoffPublication(request, publication({
        generation_id: null,
        source_identity: null,
        cancelled,
      })), String(cancelled)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('still checks a cancelled publication it does not publish anything under', async () => {
    const request = build();
    expect(verifyIndexHandoffPublication(request, publication({
      generation_id: null,
      cancelled: true,
      source_identity: { ...identity, tree_oid: 'f'.repeat(40) },
    }))).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(verifyIndexHandoffPublication(request, publication({
      generation_id: null,
      cancelled: true,
      source_identity: null,
      unfenced_paths: ['src/never-fenced.ts'],
    }))).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('reads the request version once, so a getter cannot stamp an unchecked value', async () => {
    const request = build();
    let reads = 0;
    const shifty = {
      ...request,
      get version(): typeof request.version {
        reads += 1;
        return (reads === 1 ? 1 : 2) as typeof request.version;
      },
    };
    const result = verifyIndexHandoffPublication(shifty, publication());
    if (!result.ok || result.value === undefined) {
      throw new Error(result.ok ? 'no receipt' : result.error.message);
    }
    expect(result.value.version).toBe(1);
  });

  it('refuses a hand-built request whose generation id its identity does not produce', async () => {
    const request = build();
    // The publication echoes the request exactly, so only re-deriving the id can catch it.
    const wrongGeneration = `sha256:${'0'.repeat(64)}`;
    expect(verifyIndexHandoffPublication(
      { ...request, generationId: wrongGeneration },
      publication({ generation_id: wrongGeneration }),
    )).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    // Same for an identity that is internally fine but not the one the id hashes.
    const otherIdentity = { ...identity, tree_oid: 'f'.repeat(40) };
    expect(verifyIndexHandoffPublication(
      { ...request, sourceIdentity: otherIdentity },
      publication({ source_identity: otherIdentity }),
    )).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    expect(verifyIndexHandoffPublication({ ...request, manifestId: 'other' }, publication()))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('returns an error, not a throw, when the request has no fence', async () => {
    const request = build();
    for (const expectedPaths of [undefined, null, [], 'x']) {
      expect(verifyIndexHandoffPublication(
        { ...request, expectedPaths: expectedPaths as never },
        publication({ unfenced_paths: ['src/a.ts'] }),
      ), String(expectedPaths)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('reads each request and publication field once', async () => {
    const request = build({ deletedPaths: ['src/gone.ts'] });
    const reads = { generationId: 0, unfenced_paths: 0, deleted_paths: 0 };
    const shiftyRequest = {
      ...request,
      get generationId(): string {
        reads.generationId += 1;
        return reads.generationId === 1 ? generationId : `sha256:${'0'.repeat(64)}`;
      },
    };
    const shiftyPublication = {
      ...publication({ unfenced_paths: ['src/a.ts'], deleted_paths: ['src/gone.ts'] }),
      get unfenced_paths(): unknown {
        reads.unfenced_paths += 1;
        return reads.unfenced_paths === 1 ? ['src/a.ts'] : ['src/never-fenced.ts'];
      },
      get deleted_paths(): unknown {
        reads.deleted_paths += 1;
        return reads.deleted_paths === 1 ? ['src/gone.ts'] : ['src/a.ts'];
      },
    };
    const result = verifyIndexHandoffPublication(shiftyRequest, shiftyPublication);
    if (!result.ok || result.value === undefined) {
      throw new Error(result.ok ? 'no receipt' : result.error.message);
    }
    expect(result.value.generationId).toBe(generationId);
    expect(reads).toEqual({ generationId: 1, unfenced_paths: 1, deleted_paths: 1 });
  });

  it('refuses a missing request instead of throwing', async () => {
    expect(verifyIndexHandoffPublication(null as never, publication()))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(verifyIndexHandoffPublication(undefined as never, publication()))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a request version this build does not understand', async () => {
    const request = build();
    expect(verifyIndexHandoffPublication(
      { ...request, version: 2 as typeof request.version },
      publication(),
    )).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('records the provider generation id without comparing it to ours', async () => {
    // They are different namespaces: the provider mints its own index generation id and never
    // receives ours, so requiring equality would be a provider change this slice does not make.
    const request = build();
    const result = verifyIndexHandoffPublication(request, publication({
      generation_id: `sha256:${'0'.repeat(64)}`,
    }));
    if (!result.ok || result.value === undefined) {
      throw new Error(result.ok ? 'no receipt' : result.error.message);
    }
    expect(result.value.generationId).toBe(generationId);
    expect(result.value.providerGenerationId).toBe(`sha256:${'0'.repeat(64)}`);
  });

  it('refuses a publication that names another tree', async () => {
    const request = build();
    expect(verifyIndexHandoffPublication(request, publication({ source_identity: null })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    for (const field of ['repository_id', 'manifest_id', 'revision_id', 'commit_sha', 'tree_oid', 'ref'] as const) {
      expect(verifyIndexHandoffPublication(request, publication({
        source_identity: { ...identity, [field]: 'other' },
      })), field).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('accepts a fenced path the provider skipped by policy, and refuses one it never fenced', async () => {
    const request = build();
    // The contract defines `unfenced_paths` as an expected path the scanner skipped by policy
    // while it still exists on disk: a normal successful publication, not a failure.
    const skipped = verifyIndexHandoffPublication(request, publication({ unfenced_paths: ['src/a.ts'] }));
    expect(skipped.ok, skipped.ok ? '' : skipped.error.message).toBe(true);
    expect(verifyIndexHandoffPublication(request, publication({ unfenced_paths: ['src/c.ts'] })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(verifyIndexHandoffPublication(request, publication({ unfenced_paths: 'src/a.ts' })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const empty = verifyIndexHandoffPublication(request, publication({ unfenced_paths: [] }));
    expect(empty.ok).toBe(true);
  });

  it('refuses a publication that deleted a path the request fenced', async () => {
    const request = build();
    expect(verifyIndexHandoffPublication(request, publication({ deleted_paths: ['src/a.ts'] })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    // A removal outside the fence is not compared against the request's own declarations: the
    // contract does not pin that the publication echoes them, and a scoped run carries unscoped
    // paths forward from the active generation.
    for (const path of ['src/gone.ts', 'src/other.ts']) {
      const accepted = verifyIndexHandoffPublication(request, publication({ deleted_paths: [path] }));
      expect(accepted.ok, accepted.ok ? '' : accepted.error.message).toBe(true);
    }
  });

  it('does not let a fenced path escape through the prototype', async () => {
    const request: IndexHandoffRequest = build({
      fingerprints: [{ path: 'constructor', fingerprint: `sha256:${hashA}` }],
    });
    expect(verifyIndexHandoffPublication(request, publication({ deleted_paths: ['constructor'] })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});
