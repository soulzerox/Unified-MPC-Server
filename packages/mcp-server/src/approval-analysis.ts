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
  const entries = listed.map((target) => boundedEntry(annotateTarget(target, input.workspaceRoot)));
  if (targets.length > MAX_APPROVAL_BLAST_RADIUS_ENTRIES) {
    entries.push(boundedEntry(`${targets.length - LISTED_TARGETS} more targets not listed`));
  }
  return entries;
}

/**
 * Relative targets are already workspace-relative by construction. An absolute
 * one is annotated because the difference between "inside this workspace" and
 * "somewhere else on the machine" is the fact a human needs before approving.
 * The comparison folds separators only; case is left as typed, so an unusual
 * spelling can only mislabel a path's location, never widen what is approved.
 */
function annotateTarget(target: string, workspaceRoot: string | undefined): string {
  if (workspaceRoot === undefined || !isAbsoluteTarget(target)) return target;
  return `${target} (${isWithinRoot(target, workspaceRoot) ? 'inside' : 'outside'} workspace)`;
}

function isAbsoluteTarget(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function isWithinRoot(target: string, root: string): boolean {
  const unifiedTarget = target.replaceAll('\\', '/');
  const unifiedRoot = root.replaceAll('\\', '/').replace(/\/+$/, '');
  return unifiedTarget === unifiedRoot || unifiedTarget.startsWith(`${unifiedRoot}/`);
}

function boundedEntry(value: string): string {
  return value.length <= MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH
    ? value
    : `${value.slice(0, MAX_APPROVAL_BLAST_RADIUS_ENTRY_LENGTH - 3)}...`;
}
