export type ActivityTargetDetail =
  | { readonly kind: 'files'; readonly items: readonly string[] }
  | { readonly kind: 'tools'; readonly items: readonly string[] }
  | { readonly kind: 'details'; readonly items: readonly string[] };

export interface ActivityTargetReference {
  /** Immutable started-event/call identifier used for lazy detail resolution. */
  readonly detailRef: string | null;
  readonly itemCount: number;
  readonly preview: readonly string[];
  /** True when the retained detail adds useful information beyond the compact row summary. */
  readonly hasAdditionalDetail?: boolean;
  /** True when an older record contains only a summary and cannot be losslessly expanded. */
  readonly legacyIncomplete: boolean;
}

export interface AuditEventInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly action: string;
  readonly targetSummary?: string;
  readonly permissionDecision?: string;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly action: string;
  readonly targetSummary?: string;
  readonly permissionDecision?: string;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface AuditEventQuery {
  readonly actionPrefix?: string;
  /** undefined = all workspaces; null = global/unscoped events only. */
  readonly workspaceId?: string | null;
  /** undefined = all sessions; null = legacy/unscoped events only. */
  readonly sessionId?: string | null;
}

export interface AuditEventSummaryProjection {
  readonly id: string;
  readonly timestamp: string;
  readonly action: string;
  readonly resultCode: string;
}

/** Compact row projection for activity feeds. It never contains metadata_json. */
export interface ActivityAuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly action: string;
  readonly targetSummary?: string;
  readonly resultCode: string;
  readonly durationMs: number;
  readonly toolName: string;
  readonly callId?: string;
  readonly phase: 'started' | 'completed';
  readonly errorMessage?: string;
  readonly targetDetail: ActivityTargetReference;
}

export interface AuditEventRepository {
  insert(event: AuditEvent): Promise<void>;
  list(limit?: number): Promise<AuditEvent[]>;
  listByActionPrefix(prefix: string, limit?: number): Promise<AuditEvent[]>;
  listScoped(query: AuditEventQuery, limit?: number): Promise<AuditEvent[]>;
  listSummaries(limit?: number): Promise<AuditEventSummaryProjection[]>;
  listActivityScoped(query: AuditEventQuery, limit?: number): Promise<ActivityAuditEvent[]>;
  /** Resolves at most one started-event detail by exact event ID or call ID. */
  resolveActivityTargetDetail(idOrCallId: string): Promise<ActivityTargetDetail | null>;
}

export interface CodexRunAuditInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly codexTaskId: string;
  readonly instruction: string;
  readonly resultCode: string;
  readonly durationMs: number;
  /** Bounded OTel trace id from the invoking request (#136). */
  readonly traceId?: string;
}

/** Host-owned publish credential lifecycle events (#297 S2d). */
export type PublishAuditAction =
  | 'publish_credential_grant'
  | 'publish_credential_revoke'
  | 'publish_credential_use'
  | 'publish_credential_sweep';

/**
 * One non-secret credential audit row. The secret never enters this input:
 * only lease metadata, the approval binding and the outcome are recorded, so
 * the audit log can explain a publish without becoming a credential store.
 */
export interface PublishAuditInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly action: PublishAuditAction;
  readonly remote?: string;
  readonly leaseId?: string;
  readonly approvalId?: string;
  readonly branch?: string;
  readonly expectedSha?: string;
  readonly hosts?: readonly string[];
  readonly username?: string;
  readonly pushUrlFingerprint?: string;
  readonly resultCode: string;
  readonly reason?: string;
  readonly reclaimed?: number;
  /**
   * Set when the spend could not release its lease. The publish result still
   * stands; the flag keeps the row from implying a clean spend while the
   * lease lives until its TTL sweep (#297 S2d).
   */
  readonly leaseRevokeFailed?: boolean;
  readonly durationMs?: number;
  /** Bounded W3C trace id for the credential lifecycle command or sweep (#136). */
  readonly traceId?: string;
}

/**
 * The narrow audit port a publish-credential lifecycle caller needs. Keeping
 * it structural lets the application, the runtime sweep and the CLI share the
 * same sink without importing the whole `AuditService`.
 */
export interface PublishAuditSink {
  recordPublish(input: PublishAuditInput): Promise<void>;
}

/** Structured #19 approval lifecycle facts (§20). Closed non-secret fields only. */
export type ApprovalAuditAction =
  | 'approval_requested'
  | 'approval_approved'
  | 'approval_denied'
  | 'approval_expired'
  | 'approval_cancelled'
  | 'approval_consumed';

export interface ApprovalAuditInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly action: ApprovalAuditAction;
  readonly approvalId?: string;
  readonly goalId?: string;
  readonly traceId?: string;
  readonly category?: string;
  readonly actionFingerprint?: string;
  readonly resultCode: string;
  readonly durationMs?: number;
}

export interface ApprovalAuditSink {
  recordApproval(input: ApprovalAuditInput): Promise<void>;
}

/** Outcome of one guarded mutation under a known legacy client extension path. */
export type LegacyExtensionMutationAuditOutcome =
  | 'blocked'
  | 'confirmation_required'
  | 'client_local_allowed';

/**
 * One legacy extension path guard decision (#75). Only closed identity and path
 * fields cross this seam; file contents, environment values and credentials
 * never enter the audit ledger.
 */
export interface LegacyExtensionMutationAuditInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly extensionKind: 'skill' | 'mcp';
  readonly client: string;
  readonly operation: 'install' | 'remove';
  readonly requestedPath: string;
  readonly canonicalOperation: string;
  readonly outcome: LegacyExtensionMutationAuditOutcome;
  readonly extensionScope?: 'unified' | 'client-local';
  readonly userConfirmed?: boolean;
  readonly resultCode: string;
  readonly durationMs?: number;
  /** Bounded W3C trace id when the guard decision came from a traced invocation (#136). */
  readonly traceId?: string;
}

export interface LegacyExtensionMutationAuditSink {
  recordLegacyExtensionMutation(input: LegacyExtensionMutationAuditInput): Promise<void>;
}

export interface McpToolAuditInput {
  readonly timestamp?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly callId: string;
  readonly phase: 'started' | 'completed';
  readonly targetSummary?: string;
  readonly targetDetail: ActivityTargetReference;
  /** Full sanitized detail retained lazily for either input (started) or result (completed) diagnostics. */
  readonly activityTargetDetail?: ActivityTargetDetail;
  readonly resultCode: string;
  readonly resultMessage?: string;
  readonly durationMs: number;
  readonly traceId?: string;
  readonly traceParent?: string;
  readonly authorizationMode?: 'standard' | 'full_bypass';
}
