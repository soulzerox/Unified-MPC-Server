#!/usr/bin/env node
/* global process */
// Builds the tiny SO_PEERCRED N-API shim the approval broker uses to read the
// peer uid/gid/pid of an accepted Unix socket. No node-gyp: one gcc call.
//
// A missing compiler is not a build failure. The addon is then absent and the
// broker refuses to start (fail closed) instead of silently skipping the peer
// check; the build only warns so machines without a C toolchain can still
// build and test everything else.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeDir = path.join(root, 'apps/cli/native');
const source = path.join(nativeDir, 'peercred.c');
const output = path.join(nativeDir, 'peercred.node');

function fresh() {
  try {
    return statSync(output).mtimeMs >= statSync(source).mtimeMs;
  } catch {
    return false;
  }
}

function nodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR,
    path.join(path.dirname(process.execPath), '..', 'include', 'node'),
    '/usr/include/node',
    '/usr/local/include/node',
  ].filter((entry) => typeof entry === 'string' && entry.length > 0);
  return candidates.find((dir) => existsSync(path.join(dir, 'node_api.h'))) ?? null;
}

if (!fresh()) {
  const compiler = process.env.CC && process.env.CC.length > 0 ? process.env.CC : 'gcc';
  const include = nodeIncludeDir();
  if (include === null) {
    process.stderr.write('build-cli-native-addon: node_api.h not found; skipping peercred addon (approval broker will refuse to start).\n');
    process.exit(0);
  }
  mkdirSync(nativeDir, { recursive: true });
  const result = spawnSync(compiler, [
    '-O2',
    '-fPIC',
    '-shared',
    '-DNAPI_VERSION=8',
    '-DNODE_GYP_MODULE_NAME=peercred',
    `-I${include}`,
    '-o',
    output,
    source,
  ], { encoding: 'utf8' });
  if (result.error !== undefined && result.error.code === 'ENOENT') {
    process.stderr.write(`build-cli-native-addon: ${compiler} not found; skipping peercred addon (approval broker will refuse to start).\n`);
    process.exit(0);
  }
  if (result.status !== 0) {
    process.stderr.write(`build-cli-native-addon: failed to compile peercred.c\n${result.stderr ?? ''}`);
    process.exit(1);
  }
}
