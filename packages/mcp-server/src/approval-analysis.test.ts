import { describe, expect, it } from 'vitest';
import {
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
} from '@unified-mpc/domain';
import { buildToolApprovalBlastRadius } from './approval-analysis.js';
import { codeMutationPaths, requestNamedPaths } from './harness-runtime.js';

describe('requestNamedPaths', () => {
  it('extracts every request-named path without the development-artifact filter', () => {
    expect(requestNamedPaths('write_file', { path: ' notes.md ' })).toEqual(['notes.md']);
    expect(requestNamedPaths('move_file', { sourcePath: 'a.md', destinationPath: 'b.md' })).toEqual(['a.md', 'b.md']);
    expect(requestNamedPaths('apply_patch', { files: [{ path: 'a.ts' }, { path: 'b.md' }, 'not-a-record'] })).toEqual(['a.ts', 'b.md']);
    expect(requestNamedPaths('lsp_rename', { file: 'src/a.ts' })).toEqual(['src/a.ts']);
  });

  it('names no path for a tool outside the extractor table or a malformed input', () => {
    expect(requestNamedPaths('git', { path: 'src/a.ts' })).toEqual([]);
    expect(requestNamedPaths('write_file', null)).toEqual([]);
    expect(requestNamedPaths('write_file', { path: 42 })).toEqual([]);
    expect(requestNamedPaths('write_file', { path: '   ' })).toEqual([]);
  });

  it('keeps codeMutationPaths as the development-artifact subset', () => {
    expect(codeMutationPaths('write_file', { path: 'notes.md' })).toEqual([]);
    expect(codeMutationPaths('write_file', { path: 'src/a.ts' })).toEqual(['src/a.ts']);
  });
});

describe('buildToolApprovalBlastRadius', () => {
  it('reports the request-named paths for an extractor tool', () => {
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: 'src/a.ts' } }))
      .toEqual(['src/a.ts']);
    expect(buildToolApprovalBlastRadius({ toolName: 'copy_file', input: { sourcePath: 'src/a.ts', destinationPath: 'src/b.ts' } }))
      .toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('returns undefined when the request names no target', () => {
    expect(buildToolApprovalBlastRadius({ toolName: 'git', input: { args: ['add', '--', 'src/a.ts'] } })).toBeUndefined();
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: {} })).toBeUndefined();
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: undefined })).toBeUndefined();
  });

  it('deduplicates repeated targets', () => {
    expect(buildToolApprovalBlastRadius({ toolName: 'move_file', input: { sourcePath: 'src/a.ts', destinationPath: 'src/a.ts' } }))
      .toEqual(['src/a.ts']);
    expect(buildToolApprovalBlastRadius({ toolName: 'apply_patch', input: { files: [{ path: 'src/a.ts' }, { path: 'src/a.ts' }] } }))
      .toEqual(['src/a.ts']);
  });

  it('annotates only absolute targets, and only when a workspace root is known', () => {
    const workspaceRoot = '/tmp/workspace';
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/workspace/src/a.ts' }, workspaceRoot }))
      .toEqual(['/tmp/workspace/src/a.ts (inside workspace)']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/elsewhere/a.ts' }, workspaceRoot }))
      .toEqual(['/tmp/elsewhere/a.ts (outside workspace)']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: 'src/a.ts' }, workspaceRoot }))
      .toEqual(['src/a.ts']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/elsewhere/a.ts' } }))
      .toEqual(['/tmp/elsewhere/a.ts']);
    // A sibling directory sharing the root's prefix is not inside it.
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/workspace-other/a.ts' }, workspaceRoot }))
      .toEqual(['/tmp/workspace-other/a.ts (outside workspace)']);
    // A lexical escape with `..` resolves outside; a trailing slash on the root still matches.
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/workspace/../etc/passwd' }, workspaceRoot }))
      .toEqual(['/tmp/workspace/../etc/passwd (outside workspace)']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/workspace/src/a.ts' }, workspaceRoot: '/tmp/workspace/' }))
      .toEqual(['/tmp/workspace/src/a.ts (inside workspace)']);
    // Windows roots are compared case-insensitively by the same path API.
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: 'e:\\project\\SRC\\A.TS' }, workspaceRoot: 'E:\\Project' }))
      .toEqual(['e:\\project\\SRC\\A.TS (inside workspace)']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: 'E:\\Project\\..\\outside.ts' }, workspaceRoot: 'E:\\Project' }))
      .toEqual(['E:\\Project\\..\\outside.ts (outside workspace)']);
    // POSIX paths stay case-sensitive: a different-case sibling is outside, not inside.
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/workspace/secret' }, workspaceRoot: '/tmp/WorkSpace' }))
      .toEqual(['/tmp/workspace/secret (outside workspace)']);
    expect(buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: '/tmp/WorkSpace/src/a.ts' }, workspaceRoot: '/tmp/WorkSpace' }))
      .toEqual(['/tmp/WorkSpace/src/a.ts (inside workspace)']);
  });

  it('caps the list and says how many targets it did not list', () => {
    const files = Array.from({ length: 11 }, (_, index) => ({ path: `src/file-${index}.ts` }));
    const blastRadius = buildToolApprovalBlastRadius({ toolName: 'apply_patch', input: { files } });
    expect(blastRadius).toHaveLength(MAX_APPROVAL_BLAST_RADIUS_ENTRIES);
    expect(blastRadius?.at(-1)).toBe('4 more targets not listed');
    expect(blastRadius?.slice(0, -1)).toEqual(files.slice(0, 7).map((file) => file.path));
  });

  it('keeps a long target within the per-entry bound', () => {
    const longPath = `src/${'a'.repeat(600)}.ts`;
    const [entry] = buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: longPath } }) ?? [];
    expect(entry?.length).toBe(MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH);
    expect(entry?.endsWith('...')).toBe(true);
  });

  it('keeps the location annotation on a long absolute target', () => {
    const longPath = `/tmp/elsewhere/${'a'.repeat(600)}.ts`;
    const [entry] = buildToolApprovalBlastRadius({ toolName: 'write_file', input: { path: longPath }, workspaceRoot: '/tmp/workspace' }) ?? [];
    expect(entry?.length).toBe(MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH);
    expect(entry?.endsWith(' (outside workspace)')).toBe(true);
    expect(entry?.includes('...')).toBe(true);
  });
});
