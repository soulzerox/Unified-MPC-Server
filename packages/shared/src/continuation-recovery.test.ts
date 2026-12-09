import { describe, expect, it } from 'vitest';
import { diagnoseContinuation, type ContinuationEvidence } from './continuation-recovery.js';

const diagnose = (evidence: ContinuationEvidence): ReturnType<typeof diagnoseContinuation> => diagnoseContinuation(evidence);

describe('continuation recovery diagnosis (#174)', () => {
  it('reports ready only when the transport is healthy and the host proved projection', () => {
    expect(diagnose({ transport: 'healthy', hostProjection: 'confirmed' })).toEqual({
      diagnosis: 'ready',
      action: 'none',
      retryable: false,
      goalCompletionAllowed: false,
      duplicateWorkAllowed: false,
    });
  });

  it('blames host exposure, not the transport, when a healthy bridge has no projection proof', () => {
    expect(diagnose({ transport: 'healthy', hostProjection: 'unconfirmed' })).toMatchObject({
      diagnosis: 'host_projection_unverified',
      action: 'reconnect_host_session',
      retryable: true,
    });
  });

  it('outranks every host signal while the Unified transport is down', () => {
    for (const hostProjection of ['confirmed', 'unconfirmed'] as const) {
      expect(diagnose({ transport: 'down', hostProjection })).toMatchObject({
        diagnosis: 'transport_unavailable',
        action: 'retry_transport',
        retryable: true,
      });
    }
  });

  it('never claims readiness from one axis or from unknown transport', () => {
    for (const hostProjection of ['confirmed', 'unconfirmed'] as const) {
      expect(diagnose({ transport: 'unknown', hostProjection })).toEqual({
        diagnosis: 'unverified',
        action: 'reconnect_host_session',
        retryable: true,
        goalCompletionAllowed: false,
        duplicateWorkAllowed: false,
      });
    }
  });

  it('never allows completing or duplicating durable work from a resume', () => {
    for (const transport of ['healthy', 'down', 'unknown'] as const) {
      for (const hostProjection of ['confirmed', 'unconfirmed'] as const) {
        const result = diagnose({ transport, hostProjection });
        expect(result.goalCompletionAllowed).toBe(false);
        expect(result.duplicateWorkAllowed).toBe(false);
        expect(result.retryable || result.action === 'none').toBe(true);
      }
    }
  });
});
