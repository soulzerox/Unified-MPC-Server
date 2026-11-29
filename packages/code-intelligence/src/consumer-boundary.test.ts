import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * #131 line 687: CPG/code-graph extraction and semantic retrieval stay separate consumers of the
 * same immutable source evidence, and neither grows a competing file-identity graph.
 *
 * The structural package owns the generation and the evidence id; the Thai-RAG package owns the
 * semantic index and only ever *reads* those ids (slice 20). That separation is a dependency
 * direction, so it is cheap to pin: neither package may import the other, and the identity
 * derivation may not be reimplemented on the semantic side.
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// Every source extension the package can ship, not just `.ts`: a `.tsx` or `.mjs` consumer is
// still a consumer.
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs'];

function sourcesOf(pkg: string): string[] {
  const root = path.join(repoRoot, 'packages', pkg, 'src');
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((entry) => SOURCE_EXTENSIONS.some((extension) => entry.endsWith(extension)))
    .map((entry) => path.join(root, entry))
    // This file names both packages on purpose; it is the guard, not a consumer.
    .filter((file) => !file.endsWith('consumer-boundary.test.ts'));
}

function read(pkg: string, file: string): string {
  return readFileSync(path.join(repoRoot, 'packages', pkg, file), 'utf8');
}

describe('consumer boundary', () => {
  it('does not depend on the other consumer in any dependency section', async () => {
    const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    for (const [pkg, other] of [
      ['code-intelligence', '@unified-mpc/thai-rag'],
      ['thai-rag', '@unified-mpc/code-intelligence'],
    ] as const) {
      const manifest = JSON.parse(read(pkg, 'package.json')) as Record<string, unknown>;
      for (const section of sections) {
        expect(Object.keys((manifest[section] ?? {}) as Record<string, string>), `${pkg} ${section}`)
          .not.toContain(other);
      }
    }
  });

  it('does not name the other consumer anywhere in either source tree', async () => {
    // Any spelling — bare, relative, `dist`, template literal, concatenation, even a comment —
    // counts, because matching the name at all is what a violation needs. A regex over quoted
    // specifiers would miss `import(`@unified-mpc/${name}`)`.
    //
    // A literal split across two expressions (`'thai' + '-rag'`) is not detected; a text scan
    // cannot see through that, and the boundary is enforced by the dependency direction anyway.
    for (const file of sourcesOf('code-intelligence')) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('thai-rag');
    }
    for (const file of sourcesOf('thai-rag')) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('code-intelligence');
    }
  });

  it('derives the evidence identity in one place only', async () => {
    // A second derivation on the semantic side is exactly the competing identity graph the issue
    // forbids: the two ids would look alike and mean different things.
    //
    // A text scan catches the copies that keep a name or the material: `sourceEvidenceId` hashes
    // the literal prefix `source-evidence`, so a faithful copy carries it. `structuralGenerationId`
    // hashes the six identity fields with no prefix at all, so a copy that is also renamed (say
    // `generationIdOf`) is invisible here. That is a limit of scanning text, not a hole to close
    // with a cleverer regex: the real defence is the boundary above — neither package may name or
    // depend on the other, so there is no shared type for a second derivation to agree with.
    for (const file of sourcesOf('thai-rag')) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/\b(sourceEvidenceId|structuralGenerationId)\b/);
      expect(source, file).not.toContain('source-evidence');
    }
  });
});
