import { describe, expect, it } from 'vitest';

import { CODE_INTELLIGENCE_CAPABILITY_ID } from '@unified-mpc/capabilities';

import { structuralHolderForWorkspace } from './structural-holder.js';

describe('structural holder selection (#131)', () => {
  it('pins goal workspaces as the goal holder', () => {
    expect(structuralHolderForWorkspace({ lifecycleKind: 'goal', goalId: 'goal-1' }))
      .toEqual({ kind: 'goal', id: 'goal-1' });
  });

  it('keeps project workspaces on the capability holder', () => {
    expect(structuralHolderForWorkspace({ lifecycleKind: 'project', goalId: null }))
      .toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
    expect(structuralHolderForWorkspace({})).toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
    expect(structuralHolderForWorkspace(null)).toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
    expect(structuralHolderForWorkspace(undefined)).toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
  });

  it('never invents a goal id for a goal row that lacks one', () => {
    expect(structuralHolderForWorkspace({ lifecycleKind: 'goal', goalId: null }))
      .toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
    expect(structuralHolderForWorkspace({ lifecycleKind: 'goal', goalId: '' }))
      .toEqual({ kind: 'capability', id: CODE_INTELLIGENCE_CAPABILITY_ID });
  });
});
