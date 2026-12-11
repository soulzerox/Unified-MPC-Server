import { describe, expect, it } from 'vitest';

import { classifySecretMaterial, parseSecretSuppressionsSetting, SECRET_CLASSIFICATION_POLICY_VERSION, SecretClassificationCache, secretClassificationPolicyFingerprint, suppressSecretKinds } from './secret-classification.js';

// Seeded fakes: shaped like the real thing so the patterns fire, but not real credentials.
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const GITHUB_TOKEN = `ghp_${'A'.repeat(36)}`;
const GENERIC_SECRET = 'supersecretvalue1';

describe('secret classification', () => {
  it.each([
    ['private-key-block', '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----\n'],
    ['private-key-block', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nMIIfake\n-----END PGP PRIVATE KEY BLOCK-----\n'],
    ['aws-access-key', `export const key = "${AWS_KEY}";\n`],
    ['aws-access-key', 'export const key = "ASIAIOSFODNN7EXAMPLE";\n'],
    ['aws-access-key', 'export const key = "x_AKIAIOSFODNN7EXAMPLE";\n'],
    ['aws-access-key', 'export const key = "AKIAIOSFODNN7EXAMPLEX";\n'],
    ['github-token', `export const token = "${GITHUB_TOKEN}";\n`],
    ['github-token', `export const token = "x_${GITHUB_TOKEN}";\n`],
    ['generic-credential-assignment', `const api_key = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `{"password": "${GENERIC_SECRET}"}\n`],
    ['generic-credential-assignment', `const secretKey = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `AWS_SECRET_ACCESS_KEY="${GENERIC_SECRET}"\n`],
    ['generic-credential-assignment', 'const accessKey = `supersecretvalue1`;\n'],
    ['generic-credential-assignment', `const access_key = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `const password: string = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `this.password = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `process.env.API_KEY = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `{password:"${GENERIC_SECRET}"}\n`],
    ['generic-credential-assignment', `config["password"] = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `process.env["API_KEY"] = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `password?: string = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `const api_token = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `const authToken = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `const passphrase = "correct horse battery staple";\n`],
    ['generic-credential-assignment', `const pwd = "${GENERIC_SECRET}";\n`],
    ['generic-credential-assignment', `const privateKey = "${GENERIC_SECRET}";\n`],
  ] as const)('names the %s kind', (kind, contents) => {
    expect(classifySecretMaterial(contents)).toEqual({ classification: 'secret-bearing', kinds: [kind] });
  });

  it('reports every kind present, sorted, without repeating a kind', () => {
    const contents = `const password = "${GENERIC_SECRET}";\n${AWS_KEY}\n${AWS_KEY}\n`;
    expect(classifySecretMaterial(contents)).toEqual({
      classification: 'secret-bearing',
      kinds: ['aws-access-key', 'generic-credential-assignment'],
    });
  });

  it('leaves ordinary source clean', () => {
    expect(classifySecretMaterial('export function add(a: number, b: number): number { return a + b; }\n'))
      .toEqual({ classification: 'clean' });
  });

  it('does not flag an assignment whose value is too short to be a credential', () => {
    expect(classifySecretMaterial('const password = "short";\n')).toEqual({ classification: 'clean' });
  });

  it('stays linear on long word-char and whitespace runs with no credential assignment', () => {
    // Both shapes backtracked quadratically in the regex-only form (seconds at 20-50k).
    expect(classifySecretMaterial(`${'a'.repeat(50_000)} = "${GENERIC_SECRET}";\n`)).toEqual({ classification: 'clean' });
    expect(classifySecretMaterial('a'.repeat(50_000))).toEqual({ classification: 'clean' });
    expect(classifySecretMaterial(`password${' '.repeat(40_000)}"short";\n`)).toEqual({ classification: 'clean' });
    expect(classifySecretMaterial(`password:${' '.repeat(20_000)}"short";\n`)).toEqual({ classification: 'clean' });
  });

  it('fingerprints the classification policy deterministically (#137)', () => {
    const fingerprint = secretClassificationPolicyFingerprint();
    expect(fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(secretClassificationPolicyFingerprint()).toBe(fingerprint);
    expect(SECRET_CLASSIFICATION_POLICY_VERSION).toBeGreaterThanOrEqual(1);
  });

  it('never echoes matched text in the verdict', () => {
    const verdict = classifySecretMaterial(`const api_key = "${GENERIC_SECRET}";\n${AWS_KEY}\n`);
    expect(JSON.stringify(verdict)).not.toContain(GENERIC_SECRET);
    expect(JSON.stringify(verdict)).not.toContain(AWS_KEY);
  });
});

describe('SecretClassificationCache (#137 changed-only reuse)', () => {
  it('returns the direct verdict for clean and secret-bearing contents', () => {
    const cache = new SecretClassificationCache();
    for (const contents of ['const x = 1;\n', `const api_key = "${GENERIC_SECRET}";\n`, `export const key = "${AWS_KEY}";\n`]) {
      expect(cache.classify(contents)).toEqual(classifySecretMaterial(contents));
      // Second call is the reuse path: same verdict, no new entry.
      expect(cache.classify(contents)).toEqual(classifySecretMaterial(contents));
    }
    expect(cache.size).toBe(3);
  });

  it('keys by content, not by identity of the string', () => {
    const cache = new SecretClassificationCache();
    const secret = `password = "${GENERIC_SECRET}";`;
    cache.classify(secret);
    cache.classify(['password = ', `"${GENERIC_SECRET}";`].join(''));
    expect(cache.size).toBe(1);
  });

  it('evicts oldest-first at the bound and stays correct after eviction', () => {
    const cache = new SecretClassificationCache(2);
    const alpha = cache.classify('alpha');
    const bravo = cache.classify('bravo');
    expect(cache.size).toBe(2);
    cache.classify('charlie');
    expect(cache.size).toBe(2);
    // Oldest-first: bravo survives (same stored object on hit), alpha was evicted (fresh object).
    expect(cache.classify('bravo')).toBe(bravo);
    expect(cache.classify('alpha')).not.toBe(alpha);
    expect(cache.classify('alpha')).toEqual({ classification: 'clean' });
    expect(cache.size).toBe(2);
  });

  it('handles a bound of one', () => {
    const cache = new SecretClassificationCache(1);
    const alpha = cache.classify('alpha');
    cache.classify('bravo');
    expect(cache.size).toBe(1);
    expect(cache.classify('alpha')).not.toBe(alpha);
  });

  it('freezes stored verdicts so a caller cannot poison later hits', () => {
    const cache = new SecretClassificationCache();
    const verdict = cache.classify(`const api_key = "${GENERIC_SECRET}";`);
    expect(Object.isFrozen(verdict)).toBe(true);
    if (verdict.classification === 'secret-bearing') {
      expect(Object.isFrozen(verdict.kinds)).toBe(true);
      expect(() => (verdict.kinds as string[]).push('aws-access-key')).toThrow(TypeError);
    }
    expect(cache.classify(`const api_key = "${GENERIC_SECRET}";`)).toBe(verdict);
    // Clean verdicts are frozen too: the freeze is unconditional, not secret-only.
    expect(Object.isFrozen(cache.classify('const x = 1;\n'))).toBe(true);
  });

  it('refuses a non-positive or non-integer bound', () => {
    expect(() => new SecretClassificationCache(0)).toThrow(RangeError);
    expect(() => new SecretClassificationCache(1.5)).toThrow(RangeError);
  });
});

describe('suppressSecretKinds (#137 scoped false positives)', () => {
  const verdict = classifySecretMaterial(`const api_key = "${GENERIC_SECRET}";\n${AWS_KEY}\n`);

  it('cleans a verdict when every kind is suppressed for that path', () => {
    expect(suppressSecretKinds(verdict, 'docs/example.ts', [
      { path: 'docs/example.ts', kinds: ['aws-access-key', 'generic-credential-assignment'] },
    ])).toEqual({ classification: 'clean' });
  });

  it('keeps unsuppressed kinds secret-bearing', () => {
    expect(suppressSecretKinds(verdict, 'docs/example.ts', [
      { path: 'docs/example.ts', kinds: ['aws-access-key'] },
    ])).toEqual({ classification: 'secret-bearing', kinds: ['generic-credential-assignment'] });
  });

  it('never suppresses by kind alone: a different path keeps the verdict untouched', () => {
    expect(suppressSecretKinds(verdict, 'src/real.ts', [
      { path: 'docs/example.ts', kinds: ['aws-access-key', 'generic-credential-assignment'] },
    ])).toBe(verdict);
  });

  it('passes clean verdicts and absent suppressions through untouched', () => {
    const clean = classifySecretMaterial('const x = 1;\n');
    expect(suppressSecretKinds(clean, 'src/a.ts', [{ path: 'src/a.ts', kinds: ['aws-access-key'] }])).toBe(clean);
    expect(suppressSecretKinds(verdict, 'docs/example.ts', undefined)).toBe(verdict);
    expect(suppressSecretKinds(verdict, 'docs/example.ts', [])).toBe(verdict);
  });
});

describe('parseSecretSuppressionsSetting (#137 settings source)', () => {
  it('parses valid entries and collapses duplicate kinds', () => {
    expect(parseSecretSuppressionsSetting(JSON.stringify([
      { path: 'docs/example.ts', kinds: ['aws-access-key', 'aws-access-key'] },
    ]))).toEqual([{ path: 'docs/example.ts', kinds: ['aws-access-key'] }]);
  });

  it('fails soft to no suppressions on absent, malformed, or non-array JSON', () => {
    expect(parseSecretSuppressionsSetting(null)).toEqual([]);
    expect(parseSecretSuppressionsSetting(undefined)).toEqual([]);
    expect(parseSecretSuppressionsSetting('')).toEqual([]);
    expect(parseSecretSuppressionsSetting('not json')).toEqual([]);
    expect(parseSecretSuppressionsSetting('{"path":"x"}')).toEqual([]);
  });

  it('drops malformed entries and unknown kinds individually', () => {
    expect(parseSecretSuppressionsSetting(JSON.stringify([
      { path: '', kinds: ['aws-access-key'] },
      { path: 'a.ts' },
      { path: 'b.ts', kinds: 'aws-access-key' },
      { path: 'c.ts', kinds: ['no-such-kind'] },
      { path: 'd.ts', kinds: ['github-token', 'bogus', 42] },
      'junk',
      null,
    ]))).toEqual([{ path: 'd.ts', kinds: ['github-token'] }]);
  });

  it('caps the entry count', () => {
    const many = Array.from({ length: 600 }, (_, index) => ({ path: `f${index}.ts`, kinds: ['aws-access-key'] }));
    expect(parseSecretSuppressionsSetting(JSON.stringify(many))).toHaveLength(512);
  });

  it('accepts every current kind, including generic-credential-assignment', () => {
    for (const kind of ['private-key-block', 'aws-access-key', 'github-token', 'generic-credential-assignment'] as const) {
      expect(parseSecretSuppressionsSetting(JSON.stringify([
        { path: 'a.ts', kinds: [kind] },
      ]))).toEqual([{ path: 'a.ts', kinds: [kind] }]);
    }
  });

  it('drops paths past the 1024-char cap and keeps one at exactly 1024', () => {
    const exact = 'a'.repeat(1024);
    const past = 'a'.repeat(1025);
    expect(parseSecretSuppressionsSetting(JSON.stringify([
      { path: exact, kinds: ['aws-access-key'] },
      { path: past, kinds: ['aws-access-key'] },
    ]))).toEqual([{ path: exact, kinds: ['aws-access-key'] }]);
  });

  it('trims surrounding whitespace from paths', () => {
    expect(parseSecretSuppressionsSetting(JSON.stringify([
      { path: '  docs/example.ts  ', kinds: ['aws-access-key'] },
    ]))).toEqual([{ path: 'docs/example.ts', kinds: ['aws-access-key'] }]);
  });
});
