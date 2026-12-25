import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH,
  MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH,
  MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH,
  MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH,
} from '@unified-mpc/domain';
import {
  buildToolApprovalAnalysis,
  buildToolApprovalBlastRadius,
  buildToolApprovalReversibility,
  buildToolApprovalSafeguards,
  buildToolApprovalScopeFacts,
  buildToolApprovalUncertainty,
  classifyToolApprovalRiskCategory,
  collectApprovalPathFacts,
  redactApprovalText,
  SINGLE_ACTION_BLAST_RADIUS_ENTRIES,
} from './approval-analysis.js';
import { permissionProfiles } from '@unified-mpc/permissions';
import type { CreateApprovalRequestInput, CreatedApprovalRequest } from '@unified-mpc/application';
import { ok } from '@unified-mpc/domain';
import { codeMutationPaths, requestNamedPaths } from './harness-runtime.js';
import { ToolRegistry, type ApprovalRequestCreationPort, type McpApplicationServices } from './tool-registry.js';

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
}

describe('requestNamedPaths', () => {
  it('extracts every request-named path without the development-artifact filter', () => {
    expect(requestNamedPaths('write_file', { path: ' notes.md ' })).toEqual(['notes.md']);
    expect(requestNamedPaths('move_file', { sourcePath: 'a.md', destinationPath: 'b.md' })).toEqual(['a.md', 'b.md']);
    expect(requestNamedPaths('apply_patch', { files: [{ path: 'a.ts' }, { path: 'b.md' }, 'not-a-record'] })).toEqual(['a.ts', 'b.md']);
    expect(requestNamedPaths('lsp_rename', { file: 'src/a.ts' })).toEqual(['src/a.ts']);
    expect(requestNamedPaths('read_file', { path: ' .env ' })).toEqual(['.env']);
    expect(requestNamedPaths('read_file_page', { path: 'id_rsa' })).toEqual(['id_rsa']);
    expect(requestNamedPaths('read_files', { files: [{ path: 'src/a.ts' }, { path: '.env' }] })).toEqual(['src/a.ts', '.env']);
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
    expect(buildToolApprovalBlastRadius({ toolName: 'git', input: { args: ['add', '--', 'src/a.ts'] } }))
      .toEqual(['src/a.ts']);
  });

  it('returns undefined when the request names no target', () => {
    expect(buildToolApprovalBlastRadius({ toolName: 'git', input: { args: ['status'] } })).toBeUndefined();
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
    expect(blastRadius).toHaveLength(SINGLE_ACTION_BLAST_RADIUS_ENTRIES);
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

  it('appends measured path facts, Git state, generated status and symlink warnings', () => {
    const workspaceRoot = '/tmp/workspace';
    const blastRadius = buildToolApprovalBlastRadius({
      toolName: 'delete_file',
      input: { path: '/tmp/workspace/dist/a.js' },
      workspaceRoot,
      pathFacts: [{
        target: '/tmp/workspace/dist/a.js',
        exists: true,
        kind: 'file',
        sizeBytes: 128,
        insideWorkspace: true,
        generated: true,
        gitState: 'tracked-modified',
      }],
    });
    expect(blastRadius).toEqual([
      '/tmp/workspace/dist/a.js (inside workspace; file, 128 bytes; generated output path; Git-tracked, uncommitted changes)',
    ]);
    const directory = buildToolApprovalBlastRadius({
      toolName: 'delete_file',
      input: { path: 'build' },
      workspaceRoot,
      pathFacts: [{ target: 'build', exists: true, kind: 'directory', entryCount: 3, sizeBytes: 512, insideWorkspace: true }],
    });
    expect(directory).toEqual(['build (inside workspace; directory, 3 entries, 512 bytes)']);
    const link = buildToolApprovalBlastRadius({
      toolName: 'write_file',
      input: { path: 'src/link.ts' },
      workspaceRoot,
      pathFacts: [{ target: 'src/link.ts', exists: true, kind: 'symlink', symlinkTarget: '/etc/passwd', insideWorkspace: true }],
    });
    expect(link?.[0]).toContain('symbolic link -> /etc/passwd');
  });
});

describe('collectApprovalPathFacts', () => {
  it('measures files, directories and symlinks inside a workspace', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'unified-approval-facts-'));
    try {
      await mkdir(path.join(root, 'build'), { recursive: true });
      await writeFile(path.join(root, 'build', 'a.js'), '12345');
      await writeFile(path.join(root, 'notes.md'), 'hello');
      await symlink(path.join(root, 'notes.md'), path.join(root, 'link.md'));
      const facts = await collectApprovalPathFacts({
        toolName: 'apply_patch',
        input: { files: [{ path: 'build' }, { path: 'notes.md' }, { path: 'link.md' }, { path: 'missing.ts' }] },
        workspaceRoot: root,
        gitStateForPath: async ({ target }) => target === 'notes.md' ? 'tracked-clean' : target === 'build' ? 'untracked' : undefined,
      });
      expect(facts.find((fact) => fact.target === 'build')).toMatchObject({
        exists: true, kind: 'directory', entryCount: 1, sizeBytes: 5, insideWorkspace: true, generated: true, gitState: 'untracked',
      });
      expect(facts.find((fact) => fact.target === 'notes.md')).toMatchObject({
        exists: true, kind: 'file', sizeBytes: 5, insideWorkspace: true, gitState: 'tracked-clean',
      });
      expect(facts.find((fact) => fact.target === 'link.md')).toMatchObject({
        exists: true, kind: 'symlink', symlinkTarget: path.join(root, 'notes.md'), insideWorkspace: true,
      });
      expect(facts.find((fact) => fact.target === 'missing.ts')).toMatchObject({ exists: false, kind: 'missing', insideWorkspace: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('maps permission failures on inspection to unreadable instead of missing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'unified-approval-unreadable-'));
    const locked = path.join(root, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const facts = await collectApprovalPathFacts({
        toolName: 'delete_file',
        input: { path: 'locked/secret.txt' },
        workspaceRoot: root,
      });
      expect(facts.find((fact) => fact.target === 'locked/secret.txt')).toMatchObject({ exists: false, kind: 'unreadable' });
    } finally {
      await chmod(locked, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
  it('classifies generated output by workspace-relative canonical path, not ancestor names', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'unified-approval-ancestors-'));
    const root = path.join(base, 'build', 'node_modules', 'workspace');
    try {
      await mkdir(path.join(root, 'src'), { recursive: true });
      await mkdir(path.join(root, 'dist'), { recursive: true });
      await writeFile(path.join(root, 'src', 'a.ts'), 'source');
      await writeFile(path.join(root, 'dist', 'a.js'), 'generated');
      const facts = await collectApprovalPathFacts({
        toolName: 'apply_patch',
        input: { files: [{ path: 'src/a.ts' }, { path: path.join(root, 'src', 'a.ts') }, { path: 'dist/a.js' }] },
        workspaceRoot: root,
        gitStateForPath: async ({ target }) => target.endsWith('src/a.ts') ? 'tracked-clean' : 'untracked',
      });
      const relativeSource = facts.find((fact) => fact.target === 'src/a.ts');
      const absoluteSource = facts.find((fact) => fact.target === path.join(root, 'src', 'a.ts'));
      const generated = facts.find((fact) => fact.target === 'dist/a.js');
      expect(relativeSource?.generated).toBeUndefined();
      expect(absoluteSource?.generated).toBeUndefined();
      expect(generated?.generated).toBe(true);
      expect(buildToolApprovalReversibility('delete_file', { path: 'src/a.ts' }, 'DESTRUCTIVE_FILE', { paths: [relativeSource!] }))
        .toMatchObject({ canUndo: true, summary: expect.stringContaining('Git') });
      expect(buildToolApprovalReversibility('delete_file', { path: path.join(root, 'src', 'a.ts') }, 'DESTRUCTIVE_FILE', { paths: [absoluteSource!] }))
        .toMatchObject({ canUndo: true, summary: expect.stringContaining('Git') });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('reports escaping symlinks as outside the workspace without inspecting their targets', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'unified-approval-root-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'unified-approval-outside-'));
    try {
      await mkdir(path.join(outside, 'dir'));
      await writeFile(path.join(outside, 'secret.txt'), 'secret');
      await writeFile(path.join(outside, 'dir', 'inner.txt'), '12345');
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-file.txt'));
      await symlink(path.join(outside, 'dir'), path.join(root, 'escape-dir'));
      const input = { files: [{ path: 'escape-file.txt' }, { path: 'escape-dir' }] };
      const facts = await collectApprovalPathFacts({ toolName: 'apply_patch', input, workspaceRoot: root });
      const fileFact = facts.find((fact) => fact.target === 'escape-file.txt');
      const dirFact = facts.find((fact) => fact.target === 'escape-dir');
      expect(fileFact).toMatchObject({
        exists: true,
        kind: 'symlink',
        insideWorkspace: false,
        symlinkTarget: path.join(outside, 'secret.txt'),
      });
      expect(fileFact?.sizeBytes).toBeUndefined();
      expect(dirFact).toMatchObject({ exists: true, kind: 'symlink', insideWorkspace: false });
      expect(dirFact?.entryCount).toBeUndefined();
      expect(dirFact?.sizeBytes).toBeUndefined();
      const safeguards = buildToolApprovalSafeguards('apply_patch', input, { paths: facts, workspaceId: 'ws-1' });
      expect(safeguards?.some((entry) => entry.includes('Policy path boundary'))).toBe(false);
      expect(buildToolApprovalUncertainty('apply_patch', input, 'replace', { paths: facts }))
        .toEqual(expect.arrayContaining([expect.stringContaining('symbolic link')]));
      const absoluteInput = { files: [{ path: path.join(root, 'escape-file.txt') }] };
      const absoluteFacts = await collectApprovalPathFacts({ toolName: 'apply_patch', input: absoluteInput, workspaceRoot: root });
      const absoluteBlastRadius = buildToolApprovalBlastRadius({
        toolName: 'apply_patch',
        input: absoluteInput,
        workspaceRoot: root,
        pathFacts: absoluteFacts,
      });
      expect(absoluteBlastRadius?.join('\n')).toContain('outside workspace');
      expect(absoluteBlastRadius?.join('\n')).not.toContain('inside workspace');
    } finally {
      await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
    }
  });
});

describe('classifyToolApprovalRiskCategory', () => {
  it('classifies by semantic side effect instead of executable name alone', () => {
    expect(classifyToolApprovalRiskCategory('git', { args: ['clean', '-fd'] }, 'delete')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', '--', 'src/a.ts'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'src/a.ts'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'src/file'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'README'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'HEAD', 'src/a.ts'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'HEAD', './src/a.ts'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', '.'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', '-f', 'main'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'main'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    const resolvedRef = (ref: string): { readonly resolvesAsGitRef: (target: string) => boolean } => ({
      resolvesAsGitRef: (target: string): boolean => target === ref,
    });
    expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', 'main'] }, 'replace', resolvedRef('main'))).toBe('BOUNDED_MUTATION');
    for (const ref of ['feat/foo', 'origin/main', 'v1.2.3']) {
      expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', ref] }, 'replace', resolvedRef(ref))).toBe('BOUNDED_MUTATION');
    }
    for (const ref of ['HEAD~1', '-']) {
      expect(classifyToolApprovalRiskCategory('git', { args: ['checkout', ref] }, 'replace')).toBe('BOUNDED_MUTATION');
    }
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'git', arguments: ['checkout', 'README'] }, 'delete')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'git', arguments: ['checkout', 'main'] }, 'replace', resolvedRef('main'))).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'git', arguments: ['checkout', 'main'] }, 'replace')).toBe('DESTRUCTIVE_GIT');
    expect(classifyToolApprovalRiskCategory('git', { args: ['push', 'origin', 'main'] }, 'replace')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('git', { args: ['add', '--', 'a.ts'] }, 'replace')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('process_start', { executable: 'npm', args: ['install'] }, 'execute')).toBe('PACKAGE_INSTALL');
    expect(classifyToolApprovalRiskCategory('process_start', { executable: 'npm', args: ['install', '-g', 'foo'] }, 'execute')).toBe('PRIVILEGED_SYSTEM');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'npm', arguments: ['run', 'clean'] }, 'opaque_mutation')).toBe('UNKNOWN_HIGH_RISK');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'python', arguments: ['cleanup.py'] }, 'opaque_mutation')).toBe('UNKNOWN_HIGH_RISK');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'chmod', arguments: ['777', 'a'] }, 'execute')).toBe('PERMISSION_CHANGE');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'sudo', arguments: ['ls'] }, 'opaque_mutation')).toBe('PRIVILEGED_SYSTEM');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'systemctl', arguments: ['restart', 'nginx'] }, 'execute')).toBe('SYSTEM_CONFIGURATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-X', 'POST', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-X', 'GET', 'https://example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['--request', 'HEAD', 'https://example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['https://example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-o', 'page.html', 'https://example.test'] }, 'execute')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-opage.html', 'https://example.test'] }, 'execute')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['--output=page.html', 'https://example.test'] }, 'execute')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-sLO', 'https://example.test/file'] }, 'execute')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-d@payload.json', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['--data=payload', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['--request=POST', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['--json', '{"a":1}', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-G', '-d', 'q=1', 'https://example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'curl', arguments: ['-x', 'http://proxy:8080', 'https://example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'wget', arguments: ['--post-data=secret', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'wget', arguments: ['--method=DELETE', 'https://example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'wget', arguments: ['https://example.test/file'] }, 'execute')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['example.test', 'name=John'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['example.test', 'age:=30'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['--form', 'example.test', 'file@photo.png'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['DELETE', 'example.test'] }, 'execute')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['example.test', 'q==search'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['example.test?q=1'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'http', arguments: ['GET', 'example.test'] }, 'execute')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('shell', { executable: 'cp', arguments: ['.env', '/tmp/copy'] }, 'execute')).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    expect(classifyToolApprovalRiskCategory('web_fetch', { method: 'DELETE', url: 'https://example.test' }, 'delete')).toBe('NETWORK_MUTATION');
    expect(classifyToolApprovalRiskCategory('telemetry_dashboard', { exportTrace: true }, 'opaque_mutation')).toBe('NETWORK_MUTATION');
    expect(buildToolApprovalScopeFacts('telemetry_dashboard', { exportTrace: true }))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('External OTLP trace export'),
        expect.stringContaining('Exported trace data leaves the local runtime'),
      ]));
    expect(classifyToolApprovalRiskCategory('mcp_call', { server: 'x', tool: 'do' }, 'opaque_mutation')).toBe('EXTERNAL_SIDE_EFFECT');
    expect(classifyToolApprovalRiskCategory('write_file', { path: '.env' }, 'bounded_write')).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    expect(classifyToolApprovalRiskCategory('read_file', { path: '.env' }, 'read')).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    expect(classifyToolApprovalRiskCategory('read_file_page', { path: 'id_rsa' }, 'read')).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    expect(classifyToolApprovalRiskCategory('read_files', { files: [{ path: 'src/a.ts' }, { path: '.ssh/id_ed25519' }] }, 'read')).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    expect(classifyToolApprovalRiskCategory('read_file', { path: 'src/a.ts' }, 'read')).toBe('SAFE_READ');
    expect(classifyToolApprovalRiskCategory('delete_file', { path: 'dist/a.js' }, 'delete')).toBe('DESTRUCTIVE_FILE');
    expect(classifyToolApprovalRiskCategory('write_file', { path: 'src/a.ts' }, 'bounded_write')).toBe('BOUNDED_MUTATION');
    expect(classifyToolApprovalRiskCategory('write_file', { path: 'src/a.ts' }, 'read')).toBe('SAFE_READ');
  });
});

describe('reversibility, safeguards and uncertainty', () => {
  const trackedFile = { target: 'src/a.ts', exists: true, kind: 'file' as const, insideWorkspace: true, gitState: 'tracked-clean' as const };
  const untrackedFile = { target: 'tmp/data.db', exists: true, kind: 'file' as const, insideWorkspace: true, gitState: 'untracked' as const };
  const generatedFile = { target: 'dist/a.js', exists: true, kind: 'file' as const, insideWorkspace: true, generated: true, gitState: 'untracked' as const };

  it('does not claim Git protects untracked or ignored files', () => {
    const untracked = buildToolApprovalReversibility('delete_file', { path: 'tmp/data.db' }, 'DESTRUCTIVE_FILE', { paths: [untrackedFile] });
    expect(untracked.canUndo).toBe(false);
    expect(untracked.summary).toContain('untracked');
    const tracked = buildToolApprovalReversibility('delete_file', { path: 'src/a.ts' }, 'DESTRUCTIVE_FILE', { paths: [trackedFile] });
    expect(tracked.canUndo).toBe(true);
    expect(tracked.summary).toContain('Git');
  });

  it('reports recreatable generated output and checkpoint recovery', () => {
    const generated = buildToolApprovalReversibility('delete_file', { path: 'dist/a.js' }, 'DESTRUCTIVE_FILE', { paths: [generatedFile] });
    expect(generated.summary).toContain('Recreatable');
    expect(generated.recovery).toContain('build');
    const checkpoint = buildToolApprovalReversibility('delete_file', { path: 'tmp/data.db' }, 'DESTRUCTIVE_FILE', {
      paths: [untrackedFile],
      checkpoint: { id: 'cp-1', paths: ['tmp/data.db'] },
    });
    expect(checkpoint.canUndo).toBe(true);
    expect(checkpoint.summary).toContain('Reversible only with checkpoint');
    expect(checkpoint.recovery).toContain('cp-1');
  });

  it('prefers confirmed Git and checkpoint recovery over the generated-path heuristic', () => {
    const trackedGenerated = { target: 'dist/a.js', exists: true, kind: 'file' as const, insideWorkspace: true, generated: true, gitState: 'tracked-clean' as const };
    const git = buildToolApprovalReversibility('delete_file', { path: 'dist/a.js' }, 'DESTRUCTIVE_FILE', { paths: [trackedGenerated] });
    expect(git).toMatchObject({ canUndo: true, summary: expect.stringContaining('Git') });
    expect(git.summary).not.toContain('Recreatable');
    const checkpointedGenerated = { target: 'dist/a.js', exists: true, kind: 'file' as const, insideWorkspace: true, generated: true, gitState: 'untracked' as const };
    const checkpoint = buildToolApprovalReversibility('delete_file', { path: 'dist/a.js' }, 'DESTRUCTIVE_FILE', {
      paths: [checkpointedGenerated],
      checkpoint: { id: 'cp-1', paths: ['dist/a.js'] },
    });
    expect(checkpoint).toMatchObject({ canUndo: true, summary: expect.stringContaining('checkpoint') });
    expect(checkpoint.summary).not.toContain('Recreatable');
  });

  it('classifies Git, network and unknown effects honestly', () => {
    expect(buildToolApprovalReversibility('git', { args: ['clean', '-fd'] }, 'DESTRUCTIVE_GIT', {}).summary).toContain('Irreversible');
    expect(buildToolApprovalReversibility('git', { args: ['reset', '--hard'] }, 'DESTRUCTIVE_GIT', {}).summary).toContain('Partially reversible');
    expect(buildToolApprovalReversibility('web_fetch', { method: 'DELETE' }, 'NETWORK_MUTATION', {}).canUndo).toBe(false);
    expect(buildToolApprovalReversibility('process_start', { executable: 'python', args: ['x.py'] }, 'UNKNOWN_HIGH_RISK', {}).summary).toContain('Unknown');
  });

  it('reports only real safeguards and explicit uncertainty', () => {
    const safeguards = buildToolApprovalSafeguards('delete_file', { path: 'tmp/data.db' }, {
      paths: [trackedFile, untrackedFile],
      checkpoint: { id: 'cp-1', paths: ['tmp/data.db'] },
      workspaceId: 'ws-1',
      goalId: 'goal-1',
    });
    expect(safeguards).toEqual(expect.arrayContaining([
      expect.stringContaining('checkpoint cp-1'),
      expect.stringContaining('Git tracks 1 named target'),
      expect.stringContaining('Policy path boundary'),
      expect.stringContaining('Target manifest'),
      expect.stringContaining('goal-1'),
    ]));
    expect(buildToolApprovalSafeguards('delete_file', { path: 'x' }, {})).toBeUndefined();
    const worktree = buildToolApprovalSafeguards('write_file', { path: 'src/a.ts' }, {
      paths: [trackedFile],
      workspace: { goalWorkspaceKind: 'git_worktree', branchName: 'goal/g1', parentWorkspaceId: 'ws-parent', checkpointId: 'cp-ws' },
      workspaceId: 'ws-child',
    });
    expect(worktree).toEqual(expect.arrayContaining([
      expect.stringContaining('Goal Workspace isolation: this workspace is a Git worktree on branch goal/g1 under parent workspace ws-parent'),
      expect.stringContaining('Workspace checkpoint cp-ws is recorded on this workspace'),
    ]));
    const uncertainty = buildToolApprovalUncertainty('shell', { executable: 'python', arguments: ['cleanup.py'] }, 'opaque_mutation', {
      paths: [{ target: 'x', exists: false, kind: 'missing' }],
    });
    expect(uncertainty).toEqual(expect.arrayContaining([
      expect.stringContaining('effect confidence is limited'),
      expect.stringContaining('opaque body'),
      expect.stringContaining('does not currently exist'),
    ]));
    const unreadable = buildToolApprovalUncertainty('shell', { executable: 'python', arguments: ['cleanup.py'] }, 'opaque_mutation', {
      paths: [{ target: 'locked', exists: false, kind: 'unreadable' }],
    });
    expect(unreadable).toEqual(expect.arrayContaining([expect.stringContaining('could not be inspected')]));
    expect(unreadable?.join(' ')).not.toContain('does not currently exist');
    const unreadableReversibility = buildToolApprovalReversibility('write_file', { path: 'locked' }, 'BOUNDED_MUTATION', {
      paths: [{ target: 'locked', exists: false, kind: 'unreadable' }],
    });
    expect(unreadableReversibility.summary).not.toContain('creating new files');
  });

  it('builds the full structured analysis with separated fields', () => {
    const analysis = buildToolApprovalAnalysis({
      toolName: 'delete_file',
      input: { path: 'tmp/data.db' },
      mutationKind: 'delete',
      workspaceRoot: '/tmp/workspace',
      facts: { paths: [{ ...untrackedFile, target: 'tmp/data.db', resolvedPath: '/tmp/workspace/tmp/data.db', insideWorkspace: true }], workspaceId: 'ws-1' },
    });
    expect(analysis.category).toBe('DESTRUCTIVE_FILE');
    expect(analysis.blastRadius?.[0]).toContain('/tmp/workspace/tmp/data.db');
    expect(analysis.reversibility.canUndo).toBe(false);
    expect(analysis.safeguards?.some((entry) => entry.includes('Policy path boundary'))).toBe(true);
    expect(analysis.uncertainty).toBeUndefined();
  });

  it('reports non-path scope for Git, package, system, network and delegated actions', () => {
    const gitClean = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['clean', '-fd'] },
      mutationKind: 'delete',
      facts: { workspaceId: 'ws-1' },
    });
    expect(gitClean.blastRadius).toEqual(expect.arrayContaining([
      expect.stringContaining('Git operation: `clean` in repository/worktree ws-1'),
      expect.stringContaining('uncommitted changes can be lost; remote state not affected'),
    ]));
    const resolvedRef = { resolvesAsGitRef: (target: string): boolean => target === 'main' };
    const checkoutBranch = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['checkout', 'main'] },
      mutationKind: 'replace',
      facts: { workspaceId: 'ws-1' },
      gitCheckoutRefContext: resolvedRef,
    });
    expect(checkoutBranch.category).toBe('BOUNDED_MUTATION');
    expect((checkoutBranch.blastRadius ?? []).join('\n')).toContain('conflicting uncommitted changes block the checkout rather than being overwritten');
    expect((checkoutBranch.blastRadius ?? []).join('\n')).not.toContain('uncommitted changes can be lost');
    const checkoutPath = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['checkout', 'README'] },
      mutationKind: 'delete',
      facts: { workspaceId: 'ws-1' },
    });
    expect(checkoutPath.category).toBe('DESTRUCTIVE_GIT');
    expect((checkoutPath.blastRadius ?? []).join('\n')).toContain('uncommitted changes can be lost');
    const shellCheckoutBranch = buildToolApprovalScopeFacts('shell', {
      executable: 'git',
      arguments: ['checkout', 'main'],
    }, { workspaceId: 'ws-1' }, resolvedRef);
    expect(shellCheckoutBranch.join('\n')).toContain('conflicting uncommitted changes block the checkout');
    const gitPush = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['push', 'origin', 'main'] },
      mutationKind: 'execute',
    });
    expect(gitPush.blastRadius).toEqual(expect.arrayContaining([
      expect.stringContaining('Remote state affected: pushes main to origin'),
    ]));
    const globalInstall = buildToolApprovalScopeFacts('process_start', { executable: 'npm', args: ['install', '-g', 'typescript'] }, { workspaceId: 'ws-1' });
    expect(globalInstall).toEqual(expect.arrayContaining([
      expect.stringContaining('global/system-wide scope'),
      expect.stringContaining('Affected packages/components: typescript'),
      expect.stringContaining('elevated privilege'),
    ]));
    const localInstall = buildToolApprovalScopeFacts('process_start', { executable: 'pnpm', args: ['install'] }, { workspaceId: 'ws-1' });
    expect(localInstall).toEqual(expect.arrayContaining([
      expect.stringContaining('project-local scope'),
      expect.stringContaining('dependencies declared by the project manifest/lockfile'),
    ]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'systemctl', arguments: ['restart', 'nginx'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('System configuration'), expect.stringContaining('Service/config target: nginx')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'chmod', arguments: ['600', 'secret.txt'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Permission change')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'sudo', arguments: ['rm', 'x'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Elevated privilege')]));
    expect(buildToolApprovalScopeFacts('web_fetch', { url: 'https://user:pass@example.test/api?token=abc', method: 'POST' }))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('Network destination: https://example.test/api'),
        expect.stringContaining('Network mutation (POST)'),
      ]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['-X', 'DELETE', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: DELETE')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['-X', 'GET', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Read-only network request')]));
    for (const args of [['-oout.html', 'https://example.test/item'], ['--output=out.html', 'https://example.test/item'], ['-sLO', 'https://example.test/file']]) {
      expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: args }))
        .toEqual(expect.arrayContaining([expect.stringContaining('downloaded content may be written to disk')]));
    }
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['--request', 'HEAD', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Read-only network request')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['-X', 'PUT', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: PUT')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['--request=POST', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: POST')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'curl', arguments: ['-d@payload.json', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: POST')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'wget', arguments: ['--post-data=secret', 'https://example.test/item'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: POST')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'http', arguments: ['example.test', 'name=John'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Network mutation: POST')]));
    expect(buildToolApprovalScopeFacts('shell', { executable: 'http', arguments: ['example.test', 'q==search'] }))
      .toEqual(expect.arrayContaining([expect.stringContaining('Read-only network request')]));
    expect(buildToolApprovalScopeFacts('codex_run', {}, { workspaceId: 'ws-1', goalId: 'goal-1' }))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('Delegated/external execution via `codex_run` in workspace ws-1 for goal goal-1'),
        expect.stringContaining('parent workspace ws-1; delegated job goal-1'),
      ]));
    expect(buildToolApprovalScopeFacts('mcp_call', { server: 'github', tool: 'create_issue' }))
      .toEqual(expect.arrayContaining([expect.stringContaining('child MCP server `github` tool `create_issue`')]));
  });
});

describe('approval explainability review regressions', () => {
  it('bounds blast radius entries when the annotation suffix is at or beyond the limit', () => {
    const shortLink = buildToolApprovalBlastRadius({
      toolName: 'write_file',
      input: { path: 'src/link.ts' },
      workspaceRoot: '/tmp/workspace',
      pathFacts: [{ target: 'src/link.ts', exists: true, kind: 'symlink', symlinkTarget: `target-${'b'.repeat(700)}`, insideWorkspace: false }],
    });
    expect(shortLink?.[0]?.length).toBe(MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH);
    expect(shortLink?.[0]?.endsWith('...')).toBe(true);
    const longTarget = `src/${'a'.repeat(600)}.ts`;
    const longBoth = buildToolApprovalBlastRadius({
      toolName: 'write_file',
      input: { path: longTarget },
      workspaceRoot: '/tmp/workspace',
      pathFacts: [{ target: longTarget, exists: true, kind: 'symlink', symlinkTarget: `target-${'c'.repeat(700)}`, insideWorkspace: false }],
    });
    expect(longBoth?.[0]?.length).toBe(MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH);
    expect(longBoth?.[0]?.endsWith('...')).toBe(true);
    const longUncertainty = buildToolApprovalUncertainty('shell', {
      executable: `${'x'.repeat(600)}/python`,
      arguments: ['build.py'],
    }, 'opaque_mutation');
    expect(longUncertainty).toEqual(expect.arrayContaining([expect.stringContaining('Script or package command')]));
    expect((longUncertainty ?? []).every((entry) => entry.length <= MAX_APPROVAL_UNCERTAINTY_ENTRY_LENGTH)).toBe(true);
    const longSafeguards = buildToolApprovalSafeguards('write_file', { path: 'src/a.ts' }, {
      paths: [{ target: 'src/a.ts', exists: true, kind: 'file', insideWorkspace: true }],
      workspace: { goalWorkspaceKind: 'git_worktree', branchName: 'branch-' + 'x'.repeat(600) },
    });
    expect((longSafeguards ?? []).every((entry) => entry.length <= MAX_APPROVAL_SAFEGUARD_ENTRY_LENGTH)).toBe(true);
  });

  it('redacts credentials from Git and package scope facts, analysis blast radius and reversibility', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const gitPush = buildToolApprovalScopeFacts('git', {
      args: ['push', `https://user:${token}@github.com/org/repo.git`, 'main'],
    });
    const gitPushText = gitPush.join('\n');
    expect(gitPushText).not.toContain(token);
    expect(gitPushText).not.toContain('user:');
    expect(gitPushText).toContain('[redacted]@github.com/org/repo.git');
    const gitRemote = buildToolApprovalScopeFacts('git', {
      args: ['remote', 'add', 'origin', 'https://secret-token@example.test/repo.git'],
    });
    expect(gitRemote.join('\n')).not.toContain('secret-token');
    const gitBareToken = buildToolApprovalScopeFacts('git', { args: ['push', token, 'main'] });
    expect(gitBareToken.join('\n')).not.toContain(token);
    const npmPublish = buildToolApprovalScopeFacts('process_start', {
      executable: 'npm',
      args: ['publish', '--//registry.npmjs.org/:_authToken=super-secret-value'],
    }, { workspaceId: 'ws-1' });
    expect(npmPublish.join('\n')).not.toContain('super-secret-value');
    expect(npmPublish.join('\n')).toContain('[redacted]');
    const analysis = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['push', `https://user:${token}@github.com/org/repo.git`, 'main'] },
      mutationKind: 'execute',
    });
    expect((analysis.blastRadius ?? []).join('\n')).not.toContain(token);
    expect(analysis.uncertainty ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining(token)]));
    const longSecretCheckpoint = `cp-${'a'.repeat(40)}?token=secret-value-${'b'.repeat(200)}`;
    const reversibility = buildToolApprovalReversibility('delete_file', { path: 'a.ts' }, 'DESTRUCTIVE_FILE', {
      paths: [{ target: 'a.ts', exists: true, kind: 'file', insideWorkspace: true, gitState: 'untracked' }],
      checkpoint: { id: longSecretCheckpoint, paths: ['a.ts'] },
    });
    expect(reversibility.summary.length).toBeLessThanOrEqual(MAX_APPROVAL_REVERSIBILITY_SUMMARY_LENGTH);
    expect(reversibility.recovery?.length ?? 0).toBeLessThanOrEqual(MAX_APPROVAL_REVERSIBILITY_RECOVERY_LENGTH);
    expect(JSON.stringify(reversibility)).not.toContain('secret-value');
  });

  it('redacts JSON secrets, sensitive flags, basic-auth flags and authorization headers', () => {
    const jsonPayload = JSON.stringify({
      token: 'json-token-secret',
      password: 'json-password-secret',
      nested: { apiKey: 'json-api-key-secret', value: 'visible-value' },
    });
    const redactedJson = redactApprovalText(`arguments = ${jsonPayload}`);
    expect(redactedJson).not.toContain('json-token-secret');
    expect(redactedJson).not.toContain('json-password-secret');
    expect(redactedJson).not.toContain('json-api-key-secret');
    expect(redactedJson).toContain('visible-value');
    expect(redactedJson).toContain('[redacted]');
    const spacedFlags = redactApprovalText('--password spaced-password-secret --token=inline-token-secret --api-key equals-api-secret');
    expect(spacedFlags).not.toContain('spaced-password-secret');
    expect(spacedFlags).not.toContain('inline-token-secret');
    expect(spacedFlags).not.toContain('equals-api-secret');
    const basicFlags = redactApprovalText('-u user:dash-user-secret --user=other:long-user-secret --user space:space-user-secret');
    expect(basicFlags).not.toContain('dash-user-secret');
    expect(basicFlags).not.toContain('long-user-secret');
    expect(basicFlags).not.toContain('space-user-secret');
    const attachedBasicFlags = redactApprovalText([
      '-uuser:attached-user:secret',
      '-Uproxy:attached-proxy:secret',
      '-u"quoted user:quoted:attached-secret"',
      '-uuser:x',
      '-suuser:cluster-attached:secret',
      '-sUproxy:cluster-proxy:secret',
      '-su user:cluster-separated:secret',
    ].join('\n'));
    for (const secret of ['attached-user:secret', 'attached-proxy:secret', 'quoted:attached-secret', 'user:x', 'cluster-attached:secret', 'cluster-proxy:secret', 'cluster-separated:secret']) {
      expect(attachedBasicFlags).not.toContain(secret);
    }
    expect(attachedBasicFlags).toContain('-u[redacted]');
    expect(attachedBasicFlags).toContain('-U[redacted]');
    expect(attachedBasicFlags).toContain('-su[redacted]');
    expect(attachedBasicFlags).toContain('-sU[redacted]');
    expect(redactApprovalText('curl -sS https://example.test/item')).toBe('curl -sS https://example.test/item');
    const headers = redactApprovalText([
      'Authorization: Basic dXNlcjpzZWNyZXQ=',
      'authorization=Bearer header-bearer-secret',
      '"Authorization": "Token header-token-secret"',
      '-HAuthorization: Basic attached-header-basic-secret',
      '-HProxy-Authorization: Bearer attached-header-bearer-secret',
      '-HCookie: session=attached-header-cookie-secret',
    ].join('\n'));
    for (const secret of ['dXNlcjpzZWNyZXQ=', 'header-bearer-secret', 'header-token-secret', 'attached-header-basic-secret', 'attached-header-bearer-secret', 'attached-header-cookie-secret']) {
      expect(headers).not.toContain(secret);
    }
    const extendedFlags = redactApprovalText([
      '--oauth2-bearer oauth-secret',
      '--proxy-user alice:proxy-secret',
      '-U bob:short-proxy-secret',
      '--proxy-pass proxy-pass-secret',
      '--auth httpie-auth-secret:pass',
      '-a other:httpie-short-secret',
      'standalone credentials user:standalone-secret end',
    ].join('\n'));
    for (const secret of ['oauth-secret', 'proxy-secret', 'short-proxy-secret', 'proxy-pass-secret', 'httpie-auth-secret', 'httpie-short-secret', 'standalone-secret']) {
      expect(extendedFlags).not.toContain(secret);
    }
    expect(extendedFlags).toContain('[redacted]');
    const curl = buildToolApprovalScopeFacts('shell', {
      executable: 'curl',
      arguments: ['-u', 'user:curl-basic-secret', 'https://example.test/item'],
    });
    expect(curl.join('\n')).not.toContain('curl-basic-secret');
    expect(curl.join('\n')).not.toContain('user:');
    expect(curl).toEqual(expect.arrayContaining([
      expect.stringContaining('Read-only network request'),
      expect.stringContaining('Network destination: https://example.test/item'),
    ]));
  });

  it('redacts cookie headers, cookie flags and short password flags', () => {
    const redacted = redactApprovalText([
      'curl -b "session=direct-cookie-secret" https://example.test',
      'curl -H "Cookie: session=direct-header-secret; theme=dark" https://example.test',
      'sshpass -p direct-sshpass-secret ssh example.test',
      'mysql -pdirect-mysql-secret -u user db',
      'docker login -uuser -pdirect-docker-secret',
      'docker --context foo login -uuser -pglobal-docker-secret',
      'podman --remote login -uuser -pglobal-podman-secret',
    ].join('\n'));
    for (const secret of [
      'direct-cookie-secret',
      'direct-header-secret',
      'direct-sshpass-secret',
      'direct-mysql-secret',
      'direct-docker-secret',
      'global-docker-secret',
      'global-podman-secret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('[redacted]');
  });

  it('reports capped directory scans without claiming exact counts or sizes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'unified-approval-cap-'));
    try {
      await mkdir(path.join(root, 'bulk'));
      await Promise.all(Array.from({ length: 205 }, (_, index) =>
        writeFile(path.join(root, 'bulk', `file-${index}.txt`), 'x')));
      const facts = await collectApprovalPathFacts({
        toolName: 'delete_file',
        input: { path: 'bulk' },
        workspaceRoot: root,
      });
      const fact = facts.find((entry) => entry.target === 'bulk');
      expect(fact).toMatchObject({
        exists: true,
        kind: 'directory',
        entryCount: 200,
        entryCountCapped: true,
        insideWorkspace: true,
      });
      const blastRadius = buildToolApprovalBlastRadius({
        toolName: 'delete_file',
        input: { path: 'bulk' },
        workspaceRoot: root,
        pathFacts: facts,
      });
      const entry = blastRadius?.find((value) => value.includes('bulk')) ?? '';
      expect(entry).toContain('200+ entries, scan capped');
      expect(entry).toMatch(/\d+\+ bytes/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('treats curl output variants, destructive checkout and secret file reads as non-read-only', () => {
    for (const args of [['-oout.html', 'https://example.test/item'], ['--output=out.html', 'https://example.test/item'], ['-sLO', 'https://example.test/file']]) {
      const analysis = buildToolApprovalAnalysis({
        toolName: 'shell',
        input: { executable: 'curl', arguments: args },
        mutationKind: 'execute',
      });
      expect(analysis.category).toBe('BOUNDED_MUTATION');
      expect(analysis.blastRadius).toEqual(expect.arrayContaining([expect.stringContaining('downloaded content may be written to disk')]));
      expect(analysis.reversibility.summary).not.toContain('Read-only');
    }
    for (const args of [['-HX-Custom:foo', 'https://example.test/item'], ['-HAccept:application/json', 'https://example.test/item'], ['-sHX-Custom:foo', 'https://example.test/item']]) {
      const analysis = buildToolApprovalAnalysis({
        toolName: 'shell',
        input: { executable: 'curl', arguments: args },
        mutationKind: 'execute',
      });
      expect(analysis.category).toBe('SAFE_READ');
      expect(analysis.blastRadius?.join('\n')).toContain('Read-only network request');
      expect(analysis.blastRadius?.join('\n')).not.toContain('downloaded content may be written to disk');
    }
    const checkout = buildToolApprovalAnalysis({
      toolName: 'git',
      input: { args: ['checkout', '--', 'src/a.ts'] },
      mutationKind: 'replace',
    });
    expect(checkout.category).toBe('DESTRUCTIVE_GIT');
    expect(checkout.reversibility.summary).toContain('working-tree changes');
    for (const [toolName, input] of [
      ['read_file', { path: '.env' }],
      ['read_files', { files: [{ path: 'src/a.ts' }, { path: 'id_rsa' }] }],
      ['read_file_page', { path: '.env.local' }],
    ] as const) {
      const analysis = buildToolApprovalAnalysis({ toolName, input, mutationKind: 'read' });
      expect(analysis.category).toBe('CREDENTIAL_OR_SECRET_ACCESS');
    }
  });

  it('reads project command risk, scope and opacity from the prepared project wrapper', () => {
    const wrapped = { __unifiedMpcApprovedProjectCommand: { executable: 'pnpm', args: ['test', '--runInBand'] } };
    expect(classifyToolApprovalRiskCategory('project_test', wrapped, 'execute')).toBe('UNKNOWN_HIGH_RISK');
    expect(buildToolApprovalScopeFacts('project_test', wrapped, { workspaceId: 'ws-1' }))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('Package manager: `pnpm test --runInBand` (project-local scope).'),
        expect.stringContaining('Affected packages/components'),
      ]));
    const analysis = buildToolApprovalAnalysis({
      toolName: 'project_build',
      input: { __unifiedMpcApprovedProjectCommand: { executable: 'python', args: ['build.py'] } },
      mutationKind: 'opaque_mutation',
    });
    expect(analysis.category).toBe('UNKNOWN_HIGH_RISK');
    expect(analysis.uncertainty).toEqual(expect.arrayContaining([expect.stringContaining('opaque body')]));
    expect(buildToolApprovalUncertainty('shell', {
      __unifiedMpcApprovedProjectCommand: { executable: 'python', args: ['build.py'] },
    }, 'opaque_mutation')).toEqual(expect.arrayContaining([expect.stringContaining('opaque body')]));
  });
});

describe('registry approval explainability wiring', () => {
  it('separates agent rationale from the frozen action and never lowers risk', async () => {
    const created: CreateApprovalRequestInput[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'b'.repeat(64)}` };
      },
    };
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-rationale-'));
    initGitRepo(rootPath);
    const registry = new ToolRegistry({
      git: { async run(): Promise<ReturnType<typeof ok>> { return ok({ exitCode: 0, stdout: '', stderr: '' }); } } as McpApplicationServices['git'],
    }, { clientId: 'client-1', clientName: 'client-1' }, {
      profileProvider: (): typeof permissionProfiles.full => permissionProfiles.full,
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'ws-1', rootPath }),
      approvalRequestCreationPort: port,
    });
    const rationale = 'Just cleaning temporary files; this is safe.';
    const pending = await registry.invoke('git', { workspaceId: 'ws-1', args: ['clean', '-fd'], agentRationale: rationale });
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    const input = created[0]!;
    expect(input.agentRationale).toBe(rationale);
    expect(input.category).toBe('DESTRUCTIVE_GIT');
    expect(input.frozenAction).toEqual({ tool: 'git', input: { workspaceId: 'ws-1', args: ['clean', '-fd'] } });
    expect(JSON.stringify(input.frozenAction)).not.toContain(rationale);
    expect(input.effectSummary).not.toContain(rationale);
    expect(input.reversibility?.canUndo).toBe(false);
    expect(input.reversibility?.summary).toContain('Irreversible');
    const details = (pending.structuredContent as { error: { details?: { approval?: Record<string, unknown> } } }).error.details?.approval;
    expect(details?.agentRationale).toBe(rationale);
    expect(details?.category).toBe('DESTRUCTIVE_GIT');
  });

  it('classifies package installs and opaque scripts semantically at creation', async () => {
    const categories: string[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        categories.push(input.category);
        return { approvalId: `ap-${categories.length}`, actionFingerprint: `sha256:${'c'.repeat(64)}` };
      },
    };
    const registry = new ToolRegistry({
      process: { async start(): Promise<ReturnType<typeof ok>> { return ok(undefined); } } as unknown as McpApplicationServices['process'],
    }, { clientId: 'client-1', clientName: 'client-1' }, {
      profileProvider: (): typeof permissionProfiles.safe => permissionProfiles.safe,
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'ws-1', rootPath: '/tmp/ws-1' }),
      approvalRequestCreationPort: port,
    });
    const first = await registry.invoke('process_start', { workspaceId: 'ws-1', executable: 'npm', args: ['install'] });
    const second = await registry.invoke('process_start', { workspaceId: 'ws-1', executable: 'python', args: ['cleanup.py'] });
    expect(first.structuredContent).toMatchObject({ error: { code: 'PERMISSION_REQUIRED' } });
    expect(second.structuredContent).toMatchObject({ error: { code: 'PERMISSION_REQUIRED' } });
    expect(categories).toEqual(['PACKAGE_INSTALL', 'UNKNOWN_HIGH_RISK']);
  });

  it('reports previewed project command scope, risk and opacity at approval creation', async () => {
    const created: CreateApprovalRequestInput[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'d'.repeat(64)}` };
      },
    };
    let starts = 0;
    const registry = new ToolRegistry({
      process: {
        async previewProjectCommand(): Promise<ReturnType<typeof ok>> {
          return ok({ executable: 'pnpm', args: ['test', '--runInBand'] });
        },
        async startProjectCommand(): Promise<ReturnType<typeof ok>> {
          starts += 1;
          return ok({ processId: 'process-1' });
        },
      } as unknown as McpApplicationServices['process'],
    }, { clientId: 'client-1', clientName: 'client-1' }, {
      profileProvider: (): typeof permissionProfiles.balanced => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'ws-1', rootPath: '/tmp/ws-1' }),
      approvalRequestCreationPort: port,
    });
    const pending = await registry.invoke('project_test', { workspaceId: 'ws-1' });
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(starts).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ category: 'UNKNOWN_HIGH_RISK' });
    expect(created[0]?.blastRadius).toEqual(expect.arrayContaining([
      expect.stringContaining('Package manager: `pnpm test --runInBand` (project-local scope).'),
    ]));
    expect(created[0]?.uncertainty).toEqual(expect.arrayContaining([expect.stringContaining('opaque body')]));
    expect(created[0]?.frozenAction?.input).toMatchObject({
      __unifiedMpcApprovedProjectCommand: { executable: 'pnpm', args: ['test', '--runInBand'] },
    });
  });

  it('redacts shell approval summaries before creation and display', async () => {
    const created: CreateApprovalRequestInput[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: 'ap-shell', actionFingerprint: `sha256:${'f'.repeat(64)}` };
      },
    };
    let executes = 0;
    const registry = new ToolRegistry({
      capabilities: {
        async execute(): Promise<ReturnType<typeof ok>> {
          executes += 1;
          return ok({ accepted: true });
        },
      } as unknown as McpApplicationServices['capabilities'],
    }, { clientId: 'client-1', clientName: 'client-1' }, {
      profileProvider: (): typeof permissionProfiles.safe => permissionProfiles.safe,
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'ws-1', rootPath: '/tmp/ws-1' }),
      approvalRequestCreationPort: port,
    });
    const pending = await registry.invoke('shell', {
      workspaceId: 'ws-1',
      operation: 'run',
      executable: 'curl',
      arguments: [
        '--password', 'shell-space-secret',
        '--token=shell-equals-secret',
        '--oauth2-bearer', 'shell-oauth-secret',
        '--proxy-user', 'proxy:shell-proxy-secret',
        '-H', '"Authorization: Basic c2hlbGwwOnNlY3JldA=="',
        '-u', 'user:shell-basic-secret',
        '--json', JSON.stringify({ password: 'shell-json-secret' }),
        'https://example.test/item',
      ],
    });
    expect(executes).toBe(0);
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    const summaries = [
      created[0]?.effectSummary ?? '',
      String((pending.structuredContent as { error: { message?: string } }).error.message ?? ''),
      JSON.stringify((pending.structuredContent as { error: { details?: { approval?: { effectSummary?: string } } } }).error.details?.approval?.effectSummary ?? ''),
    ].join('\n');
    for (const secret of ['shell-space-secret', 'shell-equals-secret', 'shell-oauth-secret', 'shell-proxy-secret', 'c2hlbGwwOnNlY3JldA==', 'shell-basic-secret', 'shell-json-secret']) {
      expect(summaries).not.toContain(secret);
    }
    expect(summaries).toContain('[redacted]');
    for (const command of [
      { executable: 'curl', arguments: ['-b', 'session=shell-cookie-secret', '--cookie', 'other=shell-cookie-flag-secret', '-H', 'Cookie: shell-header-cookie-secret', 'https://example.test/item'] },
      { executable: 'curl', arguments: ['-uuser:shell-attached-user:secret', '-Uproxy:shell-attached-proxy:secret', '-uuser:q', 'https://example.test/item'] },
      { executable: 'curl', arguments: ['-suuser:shell-cluster-user:secret', '-sUproxy:shell-cluster-proxy:secret', '-sS', 'https://example.test/item'] },
      { executable: 'curl', arguments: ['-HAuthorization: Basic c2hlbGxhdHRhY2hlZDpzZWNyZXQ=', '-HCookie: session=shell-attached-header-cookie-secret', 'https://example.test/item'] },
      { executable: 'curl', arguments: ['-u', 'user:shell-separated-user:secret', '--user', 'alice:shell-spaced-user:secret', 'https://example.test/item'] },
      { executable: 'sshpass', arguments: ['-p', 'shell-sshpass-secret', 'ssh', 'example.test'] },
      { executable: 'mysql', arguments: ['-p', 'shell-mysql-secret', '-u', 'user', 'db'] },
      { executable: 'docker', arguments: ['login', '-uuser', '-pshell-docker-secret'] },
      { executable: 'docker', arguments: ['--context', 'foo', 'login', '-uuser', '-pglobal-docker-secret'] },
      { executable: 'podman', arguments: ['--remote', 'login', '-uuser', '-pglobal-podman-secret'] },
    ]) {
      const extra = await registry.invoke('shell', { workspaceId: 'ws-1', operation: 'run', ...command });
      expect(extra).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    }
    const allSummaries = created.map((entry) => entry.effectSummary ?? '').join('\n');
    for (const secret of ['shell-cookie-secret', 'shell-cookie-flag-secret', 'shell-header-cookie-secret', 'shell-attached-header-cookie-secret', 'shell-attached-user:secret', 'shell-attached-proxy:secret', 'shell-cluster-user:secret', 'shell-cluster-proxy:secret', 'shell-separated-user:secret', 'shell-spaced-user:secret', 'user:q', 'shell-sshpass-secret', 'shell-mysql-secret', 'shell-docker-secret', 'global-docker-secret', 'global-podman-secret', 'c2hlbGxhdHRhY2hlZDpzZWNyZXQ=']) {
      expect(allSummaries).not.toContain(secret);
    }
    expect(allSummaries).toContain('-sS');
  });

  it('selects the checkpoint covering the most targets instead of the newest partial checkpoint', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'unified-mpc-checkpoint-fixture-'));
    const created: CreateApprovalRequestInput[] = [];
    const port: ApprovalRequestCreationPort = {
      async requestApproval(input): Promise<CreatedApprovalRequest> {
        created.push(input);
        return { approvalId: `ap-${created.length}`, actionFingerprint: `sha256:${'e'.repeat(64)}` };
      },
    };
    const registry = new ToolRegistry({
      file: { async applyPatch(): Promise<ReturnType<typeof ok>> { return ok({ paths: [] }); } } as unknown as McpApplicationServices['file'],
      checkpoint: {
        async list(): Promise<ReturnType<typeof ok>> {
          return ok([
            {
              id: 'cp-new-partial',
              workspaceId: 'ws-1',
              createdAt: '2026-12-18T00:00:00.000Z',
              files: [{ path: 'src/a.ts', contentSha256: 'aaaa', size: 1 }],
            },
            {
              id: 'cp-old-full',
              workspaceId: 'ws-1',
              createdAt: '2026-12-17T00:00:00.000Z',
              files: [
                { path: 'src/a.ts', contentSha256: 'bbbb', size: 1 },
                { path: 'src/b.ts', contentSha256: 'cccc', size: 1 },
              ],
            },
          ]);
        },
      } as unknown as McpApplicationServices['checkpoint'],
      workspaceInfo: {
        async info(): Promise<ReturnType<typeof ok>> {
          return ok({
            id: 'ws-1',
            displayName: 'ws',
            rootPath,
            realRootPath: rootPath,
            createdAt: new Date(0).toISOString(),
            kind: 'project',
          });
        },
      } as unknown as McpApplicationServices['workspaceInfo'],
    }, { clientId: 'client-1', clientName: 'client-1' }, {
      profileProvider: (): typeof permissionProfiles.balanced => permissionProfiles.balanced,
      activeWorkspaceScopeProvider: async (): Promise<{ readonly workspaceId: string; readonly rootPath: string }> => ({ workspaceId: 'ws-1', rootPath }),
      approvalRequestCreationPort: port,
    });
    const pending = await registry.invoke('apply_patch', {
      workspaceId: 'ws-1',
      files: [{ path: 'src/a.ts', content: 'a' }, { path: 'src/b.ts', content: 'b' }],
    });
    expect(pending).toMatchObject({ isError: true, structuredContent: { error: { code: 'PERMISSION_REQUIRED' } } });
    expect(created).toHaveLength(1);
    expect(created[0]?.reversibility?.summary).toContain('Reversible only with checkpoint');
    expect(created[0]?.reversibility?.recovery).toBe('Restore checkpoint cp-old-full.');
    expect(created[0]?.safeguards).toEqual(expect.arrayContaining([expect.stringContaining('cp-old-full')]));
  });
});
