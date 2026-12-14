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

/** Pending ids with their exact spelling preserved and duplicates removed. */
function pendingIds(pendingRequestIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const candidate of pendingRequestIds) {
    if (typeof candidate !== 'string') continue;
    const exact = candidate.trim();
    if (exact.length === 0 || seen.has(exact)) continue;
    seen.add(exact);
    ids.push(exact);
  }
  return ids;
}

/**
 * Resolve the typed id against the pending list.
 *
 * Ids are stored case-sensitively, so two live requests can differ only by case
 * (`AP-7F2C` and `ap-7f2c` are distinct rows) and Unicode case folding can also
 * collide (`K` and the Kelvin sign `U+212A`). An exact match therefore wins, and
 * a case-insensitive match is accepted only when it is unique; several matches
 * stay ambiguous instead of silently choosing one request.
 */
function resolvePendingId(ids: readonly string[], typed: string): string | 'ambiguous-pending' | undefined {
  const exact = ids.find((id) => id === typed);
  if (exact !== undefined) return exact;
  const wanted = normalizeId(typed);
  const matches = ids.filter((id) => normalizeId(id) === wanted);
  if (matches.length === 0) return undefined;
  if (matches.length > 1) return 'ambiguous-pending';
  return matches[0] as string;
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
  const ids = pendingIds(pendingRequestIds);

  if (rest.length === 0) {
    if (ids.length === 0) return { kind: 'absent', reason: 'missing-id' };
    if (ids.length > 1) return { kind: 'absent', reason: 'ambiguous-pending' };
    return { kind: 'decision', decision, requestId: ids[0] as string };
  }

  // The id is the only thing allowed after the command word.
  if (/\s/u.test(rest)) return { kind: 'absent', reason: 'not-a-command' };
  const resolved = resolvePendingId(ids, rest);
  if (resolved === undefined) {
    return { kind: 'absent', reason: ids.length === 0 ? 'missing-id' : 'unknown-request' };
  }
  if (resolved === 'ambiguous-pending') return { kind: 'absent', reason: 'ambiguous-pending' };
  return { kind: 'decision', decision, requestId: resolved };
}
