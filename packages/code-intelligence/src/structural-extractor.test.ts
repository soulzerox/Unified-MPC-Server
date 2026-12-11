import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';

import { extractStructuralRecord, extractStructuralRecords, type StructuralSymbol } from './structural-extractor.js';
import { symbolEvidenceId } from './symbol-evidence.js';

const created: string[] = [];

async function root(): Promise<string> {
  const value = await realpath(await mkdtemp(path.join(os.tmpdir(), 'code-intelligence-')));
  created.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

const identity: CanonicalSourceIdentity = {
  repository_id: 'repo',
  manifest_id: 'manifest',
  revision_id: 'revision',
  commit_sha: 'a'.repeat(40),
  tree_oid: 'b'.repeat(40),
  ref: 'refs/heads/main',
};

const sample = `import { readFile } from 'node:fs/promises';
export { thing } from './thing.js';

export const LIMIT = 3;
export class Outer {
  inner(): number {
    return LIMIT;
  }
}

export function run(value: string): string {
  return value;
}

interface Shape {
  width: number;
}

type Alias = Shape | null;

enum Mode {
  On,
  Off,
}

const local = require('./legacy.cjs');
const lazy = import('./lazy.js');
`;

describe('structural extractor', () => {
  it('records symbols with their container, export and line range', async () => {
    const base = await root();
    await writeFile(path.join(base, 'sample.ts'), sample);

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['sample.ts'] });
    if (!result.ok) throw new Error(result.error.message);
    const [record] = result.value;

    expect(record).toMatchObject({ path: 'sample.ts', language: 'typescript', identity, fingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect(record.symbols.map(({ evidenceId: _evidenceId, ...symbol }) => symbol)).toEqual([
      { name: 'LIMIT', kind: 'const', startLine: 4, endLine: 4, container: '', exported: true },
      { name: 'Outer', kind: 'class', startLine: 5, endLine: 9, container: '', exported: true },
      { name: 'inner', kind: 'method', startLine: 6, endLine: 8, container: 'Outer', exported: true },
      { name: 'run', kind: 'function', startLine: 11, endLine: 13, container: '', exported: true },
      { name: 'Shape', kind: 'interface', startLine: 15, endLine: 17, container: '', exported: false },
      { name: 'Alias', kind: 'type', startLine: 19, endLine: 19, container: '', exported: false },
      { name: 'Mode', kind: 'enum', startLine: 21, endLine: 24, container: '', exported: false },
      { name: 'local', kind: 'const', startLine: 26, endLine: 26, container: '', exported: false },
      { name: 'lazy', kind: 'const', startLine: 27, endLine: 27, container: '', exported: false },
    ]);
    // Every symbol carries the id symbolEvidenceId computes for its declaration (#131).
    for (const symbol of record.symbols) {
      const expected = symbolEvidenceId(identity, 'sample.ts', symbol);
      if (!expected.ok) throw new Error(expected.error.message);
      expect(symbol.evidenceId).toBe(expected.value);
    }
  });

  it('stamps symbol evidence ids that survive line moves, are shared by overloads, and change on rename (#131)', async () => {
    const before = [
      'export function pick(x: number): number;',
      'export function pick(x: string): string;',
      'export function pick(x: unknown): unknown { return x; }',
      'export function keep(): void {}',
      '',
    ].join('\n');
    const moved = `// header comment shifts every line down\n${before.replace('keep', 'kept')}`;
    const extract = (contents: string): readonly StructuralSymbol[] => {
      const result = extractStructuralRecord({ path: 'sample.ts', identity, contents });
      if (!result.ok) throw new Error(result.error.message);
      return result.value.symbols;
    };
    const first = extract(before);
    const pickIds = first.filter((symbol) => symbol.name === 'pick').map((symbol) => symbol.evidenceId);
    expect(pickIds).toHaveLength(3);
    expect(new Set(pickIds).size).toBe(1);

    const second = extract(moved);
    const keepBefore = first.find((symbol) => symbol.name === 'keep')?.evidenceId;
    const keptAfter = second.find((symbol) => symbol.name === 'kept')?.evidenceId;
    const pickAfter = second.find((symbol) => symbol.name === 'pick')?.evidenceId;
    expect(keepBefore).toBeDefined();
    expect(keptAfter).toBeDefined();
    expect(keptAfter).not.toBe(keepBefore);
    expect(pickAfter).toBe(pickIds[0]);
  });

  it('records every import form verbatim, without resolving it', async () => {
    const base = await root();
    await writeFile(path.join(base, 'sample.ts'), sample);

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['sample.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value[0]?.imports).toEqual([
      { specifier: 'node:fs/promises', kind: 'static', startLine: 1 },
      { specifier: './thing.js', kind: 're-export', startLine: 2 },
      { specifier: './legacy.cjs', kind: 'require', startLine: 26 },
      { specifier: './lazy.js', kind: 'dynamic', startLine: 27 },
    ]);
  });

  it('produces byte-identical records for the same tree and identity', async () => {
    const base = await root();
    await mkdir(path.join(base, 'src'));
    await writeFile(path.join(base, 'src', 'b.ts'), 'export const b = 1;\n');
    await writeFile(path.join(base, 'a.ts'), 'export const a = 2;\n');

    const first = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['src/b.ts', 'a.ts'] });
    const second = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['a.ts', 'src/b.ts'] });
    if (!first.ok || !second.ok) throw new Error('expected both extractions to succeed');

    expect(JSON.stringify(first.value)).toBe(JSON.stringify(second.value));
    expect(first.value.map((record) => record.path)).toEqual(['a.ts', 'src/b.ts']);
  });

  it('keeps a record for a file that does not parse, with the parser message', async () => {
    const base = await root();
    await writeFile(path.join(base, 'broken.ts'), 'export class {\n');

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['broken.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.parseError).toMatch(/^line \d+: /);
    expect(result.value[0]?.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('refuses a path outside the admitted root, and an absolute path', async () => {
    const base = await root();
    const elsewhere = await root();
    await writeFile(path.join(elsewhere, 'outside.ts'), 'export const x = 1;\n');

    const escaping = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['../outside.ts'] });
    expect(escaping).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const absolute = await extractStructuralRecords({
      repositoryRoot: base,
      identity,
      files: [path.join(elsewhere, 'outside.ts')],
    });
    expect(absolute).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses an absolute path even when it resolves inside the admitted root', async () => {
    const base = await root();
    await writeFile(path.join(base, 'a.ts'), 'export const a = 1;\n');

    const absolute = await extractStructuralRecords({
      repositoryRoot: base,
      identity,
      files: [path.join(base, 'a.ts')],
    });
    expect(absolute).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (absolute.ok) throw new Error('expected a refusal');
    expect(absolute.error.message).toMatch(/absolute/);
  });

  it('admits a legal file whose name starts with two dots, and refuses the root itself', async () => {
    const base = await root();
    await writeFile(path.join(base, '..foo.ts'), 'export const foo = 1;\n');

    const dotted = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['..foo.ts'] });
    if (!dotted.ok) throw new Error(dotted.error.message);
    expect(dotted.value.map((record) => record.path)).toEqual(['..foo.ts']);

    const itself = await extractStructuralRecords({ repositoryRoot: base, identity, files: [''] });
    expect(itself).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (itself.ok) throw new Error('expected a refusal');
    expect(itself.error.message).toMatch(/root/);
  });

  it('admits an in-root file when the repository root is reached through a symlink', async () => {
    const parent = await root();
    const base = path.join(parent, 'tree');
    const linked = path.join(parent, 'link');
    await mkdir(base);
    await symlink(base, linked);
    await writeFile(path.join(base, 'a.ts'), 'export const a = 1;\n');
    // Reachable *and* outside: without this the escaping case would only prove
    // that a missing file is refused, not that containment is judged.
    await writeFile(path.join(parent, 'outside.ts'), 'export const x = 1;\n');

    const inRoot = await extractStructuralRecords({ repositoryRoot: linked, identity, files: ['a.ts'] });
    if (!inRoot.ok) throw new Error(inRoot.error.message);
    expect(inRoot.value.map((record) => record.path)).toEqual(['a.ts']);

    const escaping = await extractStructuralRecords({ repositoryRoot: linked, identity, files: ['../outside.ts'] });
    expect(escaping).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    if (escaping.ok) throw new Error('expected a refusal');
    expect(escaping.error.message).toMatch(/outside the admitted repository root/);
  });

  it('orders records by the path they carry, not by the raw input', async () => {
    const base = await root();
    await writeFile(path.join(base, 'a.ts'), 'export const a = 1;\n');
    await writeFile(path.join(base, 'b.ts'), 'export const b = 1;\n');

    // `./b.ts` sorts before `a.ts` as a raw string, but its record is `b.ts`.
    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['./b.ts', 'a.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.map((record) => record.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('emits one record for an input that names the same admitted path twice', async () => {
    const base = await root();
    await writeFile(path.join(base, 'a.ts'), 'export const a = 1;\n');

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['a.ts', './a.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.map((record) => record.path)).toEqual(['a.ts']);
  });

  it('fingerprints the bytes read, so a BOM cannot be shared with its BOM-less twin', async () => {
    const base = await root();
    const plain = Buffer.from('export const a = 1;\n', 'utf8');
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain]);
    await writeFile(path.join(base, 'plain.ts'), plain);
    await writeFile(path.join(base, 'bom.ts'), withBom);

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['plain.ts', 'bom.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    const byPath = new Map(result.value.map((record) => [record.path, record]));
    expect(byPath.get('bom.ts')?.fingerprint).toBe(`sha256:${createHash('sha256').update(withBom).digest('hex')}`);
    expect(byPath.get('plain.ts')?.fingerprint).not.toBe(byPath.get('bom.ts')?.fingerprint);
  });

  it('sorts paths by code unit, not the process locale', async () => {
    const base = await root();
    await writeFile(path.join(base, 'zebra.ts'), 'export const z = 1;\n');
    await writeFile(path.join(base, 'äpple.ts'), 'export const a = 1;\n');

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['äpple.ts', 'zebra.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    // `localeCompare` under `en` puts `äpple` before `zebra`; code-unit order does not.
    expect(result.value.map((record) => record.path)).toEqual(['zebra.ts', 'äpple.ts']);
  });

  it('refuses a file that is not valid UTF-8 instead of hashing substituted text', async () => {
    const base = await root();
    await writeFile(path.join(base, 'broken.ts'), Buffer.from([0x65, 0x78, 0x70, 0xff, 0x0a]));

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['broken.ts'] });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('keeps the admitted path for an in-tree symlink', async () => {
    const base = await root();
    await writeFile(path.join(base, 'real.ts'), 'export const x = 1;\n');
    await symlink(path.join(base, 'real.ts'), path.join(base, 'link.ts'));

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['link.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.map((record) => record.path)).toEqual(['link.ts']);
  });

  it('refuses a symlink that escapes the admitted root', async () => {
    const base = await root();
    const elsewhere = await root();
    await writeFile(path.join(elsewhere, 'outside.ts'), 'export const x = 1;\n');
    await symlink(path.join(elsewhere, 'outside.ts'), path.join(base, 'link.ts'));

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['link.ts'] });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses a directory and an unsupported language', async () => {
    const base = await root();
    await mkdir(path.join(base, 'nested'));
    await writeFile(path.join(base, 'notes.md'), '# notes\n');

    const directory = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['nested'] });
    expect(directory).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

    const unsupported = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['notes.md'] });
    expect(unsupported).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('keeps absolute paths out of the record', async () => {
    const base = await root();
    await mkdir(path.join(base, 'src'));
    await writeFile(path.join(base, 'src', 'a.ts'), 'export function a(): void {}\n');

    const result = await extractStructuralRecords({ repositoryRoot: base, identity, files: ['src/a.ts'] });
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value[0]?.path).toBe('src/a.ts');
    expect(JSON.stringify(result.value)).not.toContain(base);
  });

  it('refuses an unsupported extension before parsing', () => {
    const result = extractStructuralRecord({ path: 'a.py', identity, contents: 'print(1)' });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('call sites', () => {
  it('records bare and member calls by their final identifier, and skips computed ones', async () => {
    const contents = [
      'declare const handler: () => void;',
      'const key = "k";',
      'export function run(): void {',
      '  handler();',
      '  api.handler();',
      '  handlers[key]();',
      '  new Handler();',
      '  handler()();',
      '  handler(); handler();',
      '}',
      '',
    ].join('\n');

    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.calls).toEqual([
      { callee: 'handler', startLine: 4 },
      { callee: 'handler', startLine: 5 },
      // `handler()()` on line 8 records the inner call; the outer one is a call on an
      // expression and has no written name. `new Handler()` on line 7 is a NewExpression,
      // not a call, so it is absent.
      { callee: 'handler', startLine: 8 },
      { callee: 'handler', startLine: 9 },
    ]);
  });

  it('records calls in source order and is byte-identical on a second run', async () => {
    const contents = 'export function a() { b(); c(); }\nexport function b() { c(); }\n';

    const first = await extractStructuralRecord({ path: 'a.ts', identity, contents });
    const second = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!first.ok || !second.ok) throw new Error('extraction failed');
    expect(first.value.calls).toEqual([
      { callee: 'b', startLine: 1 },
      { callee: 'c', startLine: 1 },
      { callee: 'c', startLine: 2 },
    ]);
    expect(second.value.calls).toEqual(first.value.calls);
  });
});

describe('heritage', () => {
  it('records implements and extends clauses by final identifier, with lines', async () => {
    const contents = [
      'export interface Base { id: string; }',
      'export interface Named extends Base, ns.Other { }',
      'export class Thing implements Codec, ns.Encoder { }',
      'export class Special extends Thing { }',
      'export class Plain { }',
      '',
    ].join('\n');

    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.heritage).toEqual([
      { relation: 'extends', name: 'Base', startLine: 2 },
      { relation: 'extends', name: 'Other', startLine: 2 },
      { relation: 'implements', name: 'Codec', startLine: 3 },
      { relation: 'implements', name: 'Encoder', startLine: 3 },
      { relation: 'extends', name: 'Thing', startLine: 4 },
    ]);
  });

  it('records no heritage for a declaration that has none', async () => {
    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents: 'export class Plain { }\n' });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.heritage).toEqual([]);
    expect(extracted.value.heritageUnresolved).toBe(false);
  });

  it('records a parenthesised supertype by its name instead of flagging it', async () => {
    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents: 'export class Wrapped extends (Base) { }\n' });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.heritage).toEqual([{ relation: 'extends', name: 'Base', startLine: 1 }]);
    expect(extracted.value.heritageUnresolved).toBe(false);
  });

  it('flags an unnamed supertype instead of letting it look like no clause', async () => {
    const contents = ['function mixin(base: unknown): new () => object { return base as new () => object; }', 'export class Mixed extends mixin(Object) { }', ''].join('\n');

    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.heritage).toEqual([]);
    expect(extracted.value.heritageUnresolved).toBe(true);
  });
});

describe('references', () => {
  it('records one entry per used name, at its first line, and skips declarations and member names', async () => {
    const contents = [
      'import { helper } from "./helper.js";',
      'const local = 1;',
      'export class Thing extends Base implements Codec {',
      '  field = helper(local);',
      '  method(param: LocalType): void {',
      '    this.name = param;',
      '    const nested = { local, key: external };',
      '    console.log(nested);',
      '  }',
      '}',
      '',
    ].join('\n');

    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.references).toEqual([
      { name: 'Base', startLine: 3 },
      { name: 'Codec', startLine: 3 },
      { name: 'helper', startLine: 4 },
      { name: 'local', startLine: 4 },
      { name: 'LocalType', startLine: 5 },
      { name: 'param', startLine: 6 },
      { name: 'external', startLine: 7 },
      { name: 'console', startLine: 8 },
      { name: 'nested', startLine: 8 },
    ]);
  });

  it('records an empty list for a file that uses no name', async () => {
    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents: 'export const answer = 42;\n' });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.references).toEqual([]);
  });

  it('skips labels, a type predicate parameter and import.meta, and keeps the real uses', async () => {
    const contents = [
      'const meta = import.meta;',
      'label: for (;;) { continue label; }',
      'function isString(value: unknown): value is string {',
      '  return Boolean(value);',
      '}',
      '',
    ].join('\n');

    const extracted = await extractStructuralRecord({ path: 'a.ts', identity, contents });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.references).toEqual([
      { name: 'Boolean', startLine: 4 },
      { name: 'value', startLine: 4 },
    ]);
  });

  it('skips a namespace re-export binding', async () => {
    const extracted = await extractStructuralRecord({
      path: 'a.ts',
      identity,
      contents: "export * as ns from './x.js';\n",
    });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.references).toEqual([]);
  });

  it('skips both halves of a JSX namespace and keeps the expression inside', async () => {
    const extracted = await extractStructuralRecord({
      path: 'a.tsx',
      identity,
      contents: 'export const el = <ns:Tag>{value}</ns:Tag>;\n',
    });

    if (!extracted.ok) throw new Error(extracted.error.message);
    expect(extracted.value.references).toEqual([{ name: 'value', startLine: 1 }]);
  });
});
