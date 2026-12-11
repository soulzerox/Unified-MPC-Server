import { describe, expect, it } from 'vitest';

import { classifySecretMaterial, SECRET_CLASSIFICATION_POLICY_VERSION, secretClassificationPolicyFingerprint } from './secret-classification.js';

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
