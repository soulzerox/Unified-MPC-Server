import { describe, expect, it } from 'vitest';

import { classifySecretMaterial } from './secret-classification.js';

// Seeded fakes: shaped like the real thing so the patterns fire, but not real credentials.
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const GITHUB_TOKEN = `ghp_${'A'.repeat(36)}`;
const GENERIC_SECRET = 'supersecretvalue1';

describe('secret classification', () => {
  it.each([
    ['private-key-block', '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----\n'],
    ['aws-access-key', `export const key = "${AWS_KEY}";\n`],
    ['github-token', `export const token = "${GITHUB_TOKEN}";\n`],
    ['generic-credential-assignment', `const api_key = "${GENERIC_SECRET}";\n`],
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

  it('never echoes matched text in the verdict', () => {
    const verdict = classifySecretMaterial(`const api_key = "${GENERIC_SECRET}";\n${AWS_KEY}\n`);
    expect(JSON.stringify(verdict)).not.toContain(GENERIC_SECRET);
    expect(JSON.stringify(verdict)).not.toContain(AWS_KEY);
  });
});
