import path from 'node:path';
import {
  MAX_APPROVAL_BLAST_RADIUS_ENTRIES,
  MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH,
} from '@unified-mpc/domain';
import { requestNamedPaths } from './harness-runtime.js';

export interface ToolApprovalBlastRadiusInput {
  readonly toolName: string;
  /** Post-preparation input the approval freezes, so the report describes the exact action. */
  readonly input: unknown;
  /** Active workspace root, when the registry knows one. Absolute targets are annotated against it. */
  readonly workspaceRoot?: string;
}

/** One entry of the list is the "N more targets not listed" note, so a long list still fits the record's bound. */
const LISTED_TARGETS = MAX_APPROVAL_BLAST_RADIUS_ENTRIES - 1;
const TRUNCATION_SUFFIX = '...';

/**
 * Concrete targets an approval request would touch, derived from the request's
 * own path fields (#19 §8) — never from a caller-supplied analysis. Only the
 * request-named paths are claimed: a tool that names none (`git`, `shell`, a
 * host task) gets `undefined` rather than an invented scope, because absence of
 * a target in the request is not evidence of absence of an effect.
 */
export function buildToolApprovalBlastRadius(input: ToolApprovalBlastRadiusInput): readonly string[] | undefined {
  const targets = [...new Set(requestNamedPaths(input.toolName, input.input))];
  if (targets.length === 0) return undefined;
  const listed = targets.length <= MAX_APPROVAL_BLAST_RADIUS_ENTRIES ? targets : targets.slice(0, LISTED_TARGETS);
  const entries = listed.map((target) => boundedEntry(target, input.workspaceRoot));
  if (targets.length > MAX_APPROVAL_BLAST_RADIUS_ENTRIES) {
    entries.push(boundedEntry(`${targets.length - LISTED_TARGETS} more targets not listed`, undefined));
  }
  return entries;
}

/**
 * Relative targets are already workspace-relative by construction. An absolute
 * one is annotated because the difference between "inside this workspace" and
 * "somewhere else on the machine" is the fact a human needs before approving,
 * so the check resolves the target first: `..` segments and the two spellings
 * of a Windows root are decided the way the registry's own containment does,
 * not by a string prefix that a lexical escape can defeat.
 */
function boundedEntry(target: string, workspaceRoot: string | undefined): string {
  const suffix = annotationSuffix(target, workspaceRoot);
  const available = MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH - suffix.length;
  const shown = target.length <= available
    ? target
    : `${target.slice(0, available - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  return `${shown}${suffix}`;
}

function annotationSuffix(target: string, workspaceRoot: string | undefined): string {
  if (workspaceRoot === undefined || !isAbsoluteTarget(target)) return '';
  return isWithinRoot(target, workspaceRoot) ? ' (inside workspace)' : ' (outside workspace)';
}

function isAbsoluteTarget(value: string): boolean {
  // win32.isAbsolute also accepts /tmp, so the dialect comes from the spelling first.
  return approvalPathApi(value).isAbsolute(value);
}

// Same dialect rule as the registry (workspacePathApi): never ask win32.isAbsolute,
// which accepts every POSIX absolute path and would make the POSIX branch dead.
function approvalPathApi(value: string): typeof path.win32 {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//') ? path.win32 : path.posix;
}

function isWithinRoot(target: string, root: string): boolean {
  const pathApi = approvalPathApi(root);
  if (approvalPathApi(target) !== pathApi) return false;
  const fold = pathApi === path.win32 ? (value: string): string => value.toLowerCase() : (value: string): string => value;
  const normalizedRoot = fold(pathApi.resolve(root));
  const relative = pathApi.relative(normalizedRoot, fold(pathApi.resolve(normalizedRoot, target)));
  return relative === '' || (!pathApi.isAbsolute(relative) && relative.split(pathApi.sep)[0] !== '..');
}
