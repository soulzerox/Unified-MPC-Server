/**
 * Parsing of a human decision reply for one approval request (#19 §2, §15).
 *
 * A reply means permission for the request it names, never authority for
 * anything similar: the caller still spends the exact-action record once, and
 * nothing here can widen a grant.
 *
 * Deliberately strict. Only a message that is *entirely* an `Approve <id>` or
 * `Deny <id>` command is a decision, so a question, a remark or a command
 * followed by other instructions is left for a human to mean it explicitly.
 * The id is resolved against the pending list, so a guessed, stale or
 * not-yet-created id can never address a request. With several requests
 * pending an id-less command is ambiguous rather than guessed; issue #19 §15
 * requires explicit request identity in that case.
 */

export type ApprovalDecision = 'approve' | 'deny';

export type ApprovalDecisionReply =
  | { readonly kind: 'decision'; readonly decision: ApprovalDecision; readonly requestId: string }
  | { readonly kind: 'absent'; readonly reason: 'not-a-command' | 'missing-id' | 'ambiguous-pending' | 'unknown-request' };

const COMMAND = /^(approve|deny)\b(.*)$/iu;

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

function pendingIds(pendingRequestIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const candidate of pendingRequestIds) {
    if (typeof candidate !== 'string') continue;
    const normalized = normalizeId(candidate);
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    ids.push(candidate.trim());
  }
  return ids;
}

/**
 * Parse one reply against the requests that are actually pending.
 * `absent` is the safe default: it never carries authority.
 */
export function parseApprovalDecisionReply(
  text: string,
  pendingRequestIds: readonly string[],
): ApprovalDecisionReply {
  if (typeof text !== 'string') return { kind: 'absent', reason: 'not-a-command' };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { kind: 'absent', reason: 'not-a-command' };
  // A reply that spans lines is not a bare command, whatever it starts with.
  if (/[\r\n\u0085\u2028\u2029]/u.test(trimmed)) return { kind: 'absent', reason: 'not-a-command' };
  const match = COMMAND.exec(trimmed);
  if (match === null) return { kind: 'absent', reason: 'not-a-command' };
  const decision: ApprovalDecision = match[1]?.toLowerCase() === 'deny' ? 'deny' : 'approve';
  const rest = (match[2] ?? '').trim();

  if (rest.length === 0) {
    const ids = pendingIds(pendingRequestIds);
    if (ids.length === 0) return { kind: 'absent', reason: 'missing-id' };
    if (ids.length > 1) return { kind: 'absent', reason: 'ambiguous-pending' };
    return { kind: 'decision', decision, requestId: ids[0] as string };
  }

  // The id is the only thing allowed after the command word.
  if (/\s/u.test(rest)) return { kind: 'absent', reason: 'not-a-command' };
  const wanted = normalizeId(rest);
  const matched = pendingIds(pendingRequestIds).find((id) => normalizeId(id) === wanted);
  if (matched === undefined) {
    return { kind: 'absent', reason: pendingRequestIds.length === 0 ? 'missing-id' : 'unknown-request' };
  }
  return { kind: 'decision', decision, requestId: matched };
}
