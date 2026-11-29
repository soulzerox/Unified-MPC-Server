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

function sourcesOf(pkg: string): string[] {
  const root = path.join(repoRoot, 'packages', pkg, 'src');
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => path.join(root, entry))
    // This file names both packages on purpose; it is the guard, not a consumer.
    .filter((file) => !file.endsWith('consumer-boundary.test.ts'));
}

function read(pkg: string, file: string): string {
  return readFileSync(path.join(repoRoot, 'packages', pkg, file), 'utf8');
}

describe('consumer boundary', () => {
  it('does not depend on the other consumer in either package manifest', async () => {
    const structural = JSON.parse(read('code-intelligence', 'package.json')) as {
      dependencies?: Record<string, string>;
    };
    const semantic = JSON.parse(read('thai-rag', 'package.json')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(structural.dependencies ?? {})).not.toContain('@unified-mpc/thai-rag');
    expect(Object.keys(semantic.dependencies ?? {})).not.toContain('@unified-mpc/code-intelligence');
  });

  it('does not import the other consumer from either source tree', async () => {
    for (const file of sourcesOf('code-intelligence')) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('@unified-mpc/thai-rag');
    }
    for (const file of sourcesOf('thai-rag')) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('@unified-mpc/code-intelligence');
    }
  });

  it('derives the evidence identity in one place only', async () => {
    // A second derivation on the semantic side is exactly the competing identity graph the issue
    // forbids: the two ids would look alike and mean different things.
    for (const file of sourcesOf('thai-rag')) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/export function (sourceEvidenceId|structuralGenerationId)\b/);
      expect(source, file).not.toContain('source-evidence\\0v1\\0');
    }
  });
});
