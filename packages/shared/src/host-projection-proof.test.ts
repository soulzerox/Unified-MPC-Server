import { describe, expect, it } from 'vitest';
import {
  HOST_PROJECTION_PROOF_TTL_MS,
  evaluateHostProjectionProof,
  parseHostProjectionProof,
  serializeHostProjectionProof,
} from './host-projection-proof.js';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const proof = { generation: 'generation-1', seenAt: new Date(NOW - 1_000).toISOString() };

describe('host projection proof (#174)', () => {
  it('round-trips a serialized proof and rejects anything that is not one', () => {
    expect(parseHostProjectionProof(serializeHostProjectionProof(proof))).toEqual(proof);
    for (const raw of [null, '', 'null', '{}', '{"generation":""}', '{"generation":"g"}', '{"generation":"g","seenAt":"not-a-date"}', 'not json']) {
      expect(parseHostProjectionProof(raw)).toBeNull();
    }
  });

  it('confirms only the generation that is serving now while the proof is fresh', () => {
    expect(evaluateHostProjectionProof({ proof, generation: 'generation-1', now: NOW }))
      .toEqual({ hostProjection: 'confirmed', ageMs: 1_000 });
  });

  it('refuses a superseded generation, a missing proof and a stale proof', () => {
    expect(evaluateHostProjectionProof({ proof, generation: 'generation-2', now: NOW }))
      .toEqual({ hostProjection: 'unconfirmed', reason: 'foreign_generation' });
    expect(evaluateHostProjectionProof({ proof, generation: undefined, now: NOW }))
      .toEqual({ hostProjection: 'unconfirmed', reason: 'foreign_generation' });
    expect(evaluateHostProjectionProof({ proof: null, generation: 'generation-1', now: NOW }))
      .toEqual({ hostProjection: 'unconfirmed', reason: 'missing' });
    expect(evaluateHostProjectionProof({ proof, generation: 'generation-1', now: NOW + HOST_PROJECTION_PROOF_TTL_MS + 1 }))
      .toMatchObject({ hostProjection: 'unconfirmed', reason: 'stale' });
  });

  it('treats a clock that went backwards as unverified instead of fresh', () => {
    expect(evaluateHostProjectionProof({ proof, generation: 'generation-1', now: NOW - 60_000 }))
      .toMatchObject({ hostProjection: 'unconfirmed', reason: 'stale' });
  });
});
