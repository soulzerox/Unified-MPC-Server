import {
  evaluateMergeEvidence,
  MergeReconciliationRefConflictError,
  reconcileMergeEvidence,
  type MergeMethod,
  type MergeObservation,
  type MergeReconciliationReason,
  type MergeReconciliationRecord,
  type MergeVerificationReceipt,
  type RepositoryMergePolicy,
} from '@unified-mpc/domain';

export interface MergeReconciliationReceiptRecord {
  readonly receiptRef: string;
  readonly receipt: MergeVerificationReceipt;
}

export interface MergeReconciliationReceiptReader {
  getByRef(receiptRef: string): Promise<MergeReconciliationReceiptRecord | undefined>;
}

export interface ExactHeadMergeReconciliationReceiptReader {
  listForExactHead(request: {
    readonly repository: string;
    readonly pullRequest: number;
    readonly headSha: string;
    readonly limit?: number;
  }): Promise<readonly MergeReconciliationReceiptRecord[]>;
}

export interface MergeReconciliationHistoryWriter {
  append(record: MergeReconciliationRecord): Promise<{
    readonly appended: boolean;
    readonly record: MergeReconciliationRecord;
  }>;
}

export interface MergeReconciliationRequest {
  readonly policy: RepositoryMergePolicy;
  readonly expectedMergeMethod: MergeMethod;
  readonly observation: MergeObservation;
  readonly receiptRef?: string;
}

export type MergeReconciliationInspectReason =
  | 'receipt_store_error'
  | 'receipt_identity_mismatch'
  | 'reconciliation_store_error'
  | 'reconciliation_ref_conflict'
  | MergeReconciliationReason;

export type MergeReconciliationResult =
  | {
      readonly status: 'reconciled' | 'policy_breach';
      readonly record: MergeReconciliationRecord;
    }
  | {
      readonly status: 'inspect_required';
      readonly reason: MergeReconciliationInspectReason;
      readonly receiptRef?: string;
      readonly record?: MergeReconciliationRecord;
    };

export interface MergeObservationRequest {
  readonly repository: string;
  readonly pullRequest: number;
  readonly traceId?: string;
}

export interface MergeObservationReader {
  observe(request: MergeObservationRequest): Promise<MergeObservation>;
}

export interface ObservedMergeReconciliationRequest {
  readonly policy: RepositoryMergePolicy;
  readonly repository: string;
  readonly pullRequest: number;
  readonly expectedMergeMethod: MergeMethod;
  readonly receiptRef?: string;
  readonly traceId?: string;
}

export type ObservedMergeReconciliationResult = MergeReconciliationResult | {
  readonly status: 'inspect_required';
  readonly reason: 'merge_observation_error';
  readonly receiptRef?: string;
};

export class ObservedMergeReconciliationService {
  public constructor(
    private readonly observer: MergeObservationReader,
    private readonly reconciliation: Pick<MergeReconciliationService, 'reconcile'>,
  ) {}

  public async reconcile(request: ObservedMergeReconciliationRequest): Promise<ObservedMergeReconciliationResult> {
    let observation: MergeObservation;
    try {
      observation = await this.observer.observe({
        repository: request.repository,
        pullRequest: request.pullRequest,
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
    } catch {
      return {
        status: 'inspect_required',
        reason: 'merge_observation_error',
        ...(request.receiptRef === undefined ? {} : { receiptRef: request.receiptRef }),
      };
    }

    return this.reconciliation.reconcile({
      policy: request.policy,
      expectedMergeMethod: request.expectedMergeMethod,
      observation,
      ...(request.receiptRef === undefined ? {} : { receiptRef: request.receiptRef }),
    });
  }
}

export class AutomaticMergeReconciliationService {
  public constructor(
    private readonly observer: MergeObservationReader,
    private readonly receiptReader: ExactHeadMergeReconciliationReceiptReader,
    private readonly reconciliation: Pick<MergeReconciliationService, 'reconcile'>,
  ) {}

  public async reconcile(request: ObservedMergeReconciliationRequest): Promise<ObservedMergeReconciliationResult> {
    let observation: MergeObservation;
    try {
      observation = await this.observer.observe({
        repository: request.repository,
        pullRequest: request.pullRequest,
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
    } catch {
      return { status: 'inspect_required', reason: 'merge_observation_error' };
    }

    let receiptRef: string | undefined;
    if (observation.merged) {
      let receipts: readonly MergeReconciliationReceiptRecord[];
      try {
        receipts = await this.receiptReader.listForExactHead({
          repository: observation.repository,
          pullRequest: observation.pullRequest,
          headSha: observation.headSha,
          limit: 100,
        });
      } catch {
        return { status: 'inspect_required', reason: 'receipt_store_error' };
      }

      const subject = {
        repository: observation.repository,
        pullRequest: observation.pullRequest,
        headSha: observation.headSha,
        baseBranch: observation.baseBranch,
        ...(observation.baseSha === undefined ? {} : { baseSha: observation.baseSha }),
      };
      const selected = receipts.find((record) => evaluateMergeEvidence(request.policy, subject, record.receipt).status === 'MERGE_ALLOWED')
        ?? receipts[0];
      receiptRef = selected?.receiptRef;
    }

    return this.reconciliation.reconcile({
      policy: request.policy,
      expectedMergeMethod: request.expectedMergeMethod,
      observation,
      ...(receiptRef === undefined ? {} : { receiptRef }),
    });
  }
}

export class MergeReconciliationService {
  public constructor(
    private readonly receiptReader: MergeReconciliationReceiptReader,
    private readonly historyWriter: MergeReconciliationHistoryWriter,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async reconcile(request: MergeReconciliationRequest): Promise<MergeReconciliationResult> {
    const receiptRef = request.receiptRef?.trim();
    let receipt: MergeVerificationReceipt | undefined;

    if (receiptRef !== undefined) {
      let stored: MergeReconciliationReceiptRecord | undefined;
      try {
        stored = await this.receiptReader.getByRef(receiptRef);
      } catch {
        return {
          status: 'inspect_required',
          reason: 'receipt_store_error',
          receiptRef,
        };
      }

      if (stored !== undefined && stored.receiptRef !== receiptRef) {
        return {
          status: 'inspect_required',
          reason: 'receipt_identity_mismatch',
          receiptRef,
        };
      }
      receipt = stored?.receipt;
    }

    const decision = reconcileMergeEvidence(
      request.policy,
      request.observation,
      receipt,
      request.expectedMergeMethod,
    );
    const record: MergeReconciliationRecord = {
      reconciliationRef: reconciliationRef(request.observation),
      ...(receiptRef === undefined ? {} : { receiptRef }),
      ...(receipt === undefined ? {} : { receipt }),
      // Records are immutable evidence compared byte-for-byte by the store, so
      // a runtime-only field must not enter them: adding `checkoutPath` to a
      // policy would otherwise make every already-recorded merge conflict with
      // its own re-observation and stall the poll cursor forever.
      policy: evidencePolicy(request.policy),
      expectedMergeMethod: request.expectedMergeMethod,
      observation: request.observation,
      decision,
      recordedAt: this.now().toISOString(),
    };

    let persisted: MergeReconciliationRecord;
    try {
      persisted = (await this.historyWriter.append(record)).record;
    } catch (error) {
      if (error instanceof MergeReconciliationRefConflictError) {
        return {
          status: 'inspect_required',
          reason: 'reconciliation_ref_conflict',
          ...(receiptRef === undefined ? {} : { receiptRef }),
          record: error.persisted,
        };
      }
      return {
        status: 'inspect_required',
        reason: 'reconciliation_store_error',
        ...(receiptRef === undefined ? {} : { receiptRef }),
      };
    }

    if (decision.status === 'RECONCILED') {
      return { status: 'reconciled', record: persisted };
    }
    if (decision.status === 'POLICY_BREACH') {
      return { status: 'policy_breach', record: persisted };
    }
    return {
      status: 'inspect_required',
      reason: decision.reason,
      record: persisted,
    };
  }
}

function reconciliationRef(observation: MergeObservation): string {
  const identity = observation.mergeSha ?? observation.headSha;
  return `merge-reconciliation:${observation.repository}#${observation.pullRequest}@${identity}`;
}

/**
 * The policy as evidence.
 *
 * `checkoutPath` tells the runtime *where* to read Git; it does not describe
 * the merge, so it is not part of what a record attests. Keeping it out means a
 * policy that later adopts or moves the field still re-observes the same merge
 * as the same evidence instead of conflicting with its own history.
 */
function evidencePolicy(policy: RepositoryMergePolicy): RepositoryMergePolicy {
  const { checkoutPath: _checkoutPath, ...evidence } = policy;
  void _checkoutPath;
  return evidence;
}
