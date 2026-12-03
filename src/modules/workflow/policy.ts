import type { ResolutionPolicy } from '../resolutions/campaign-remedy-policy.js';
import type { PublicCaseStatus } from '../../contracts/toc.js';
import { mapToPublicCaseState } from '../cases/public-status.js';

/**
 * CaseWorkflowPolicy — the single source of truth for workflow state mapping
 * (ADR redesign §5.2 / §7). Pure, database-free, unit-testable.
 *
 * The admin list/detail/transition validation and the consumer-facing
 * status-lookup endpoint all consume the SAME `evaluate` function, so the
 * legal-transition and stage mapping can never drift between back-end and
 * front-end again (the old `LEGAL_TRANSITIONS` copy in the admin front-end is
 * retired — see B2).
 *
 * `responsibleDepartment` is a *display* value only. It is NOT an authorization
 * subject and must never be promoted into one (ADR redesign §17).
 */

export type CaseStatus =
  | 'submitted'
  | 'escalated'
  | 'triage'
  | 'under_review'
  | 'need_info'
  | 'approved'
  | 'rejected'
  | 'duplicate'
  | 'withdrawn'
  | 'closure_review'
  | 'closed';

export type ReportabilityStatus = 'pending' | 'filed' | 'documented_non_reportable';

export type ResolutionType = 'replacement' | 'refund';
export type ResolutionStatus = 'requested' | 'approved' | 'externally_completed' | 'cancelled';

export type Department = 'customer_service' | 'compliance' | 'logistics' | 'finance' | 'none';

/** The inputs `evaluate` needs. Everything else stays out of the policy. */
export interface WorkflowCaseState {
  resolutionPolicy?: ResolutionPolicy;
  caseStatus: CaseStatus;
  subtype: 'standard' | 'injury_hazard';
  incidentFlag: boolean;
  /** null when there is no incident / reportability review. */
  reportabilityStatus: ReportabilityStatus | null;
  /** null when the case has no resolution row yet (pre-backfill window). */
  resolution: {
    workflowVersion?: string | null;
    requestedType: ResolutionType | null;
    approvedType: ResolutionType | null;
    status: ResolutionStatus | null;
  } | null;
}

export interface WorkflowSnapshot {
  currentStage: string;
  responsibleDepartment: Department;
  nextAction: string;
  /** Stable action ids the operator may take from this state. */
  allowedActions: string[];
  /** Stable reason codes explaining which transitions are currently blocked. */
  blockingReasons: string[];
  /** Consumer-facing status (ADR redesign §9.9); see `publicStatus` below. */
  publicStatus: PublicCaseStatus;
}

/** Stable blocking-reason codes. */
export const BLOCKING_REASONS = {
  RESOLUTION_NOT_EXTERNALLY_COMPLETED: 'resolution_not_externally_completed',
  REPORTABILITY_PENDING: 'reportability_pending',
  CAMPAIGN_REMEDY_UNAVAILABLE: 'campaign_remedy_unavailable',
  UNSUPPORTED_CAMPAIGN_REMEDY: 'unsupported_campaign_remedy',
  RESOLUTION_POLICY_REVIEW_REQUIRED: 'resolution_policy_review_required',
} as const;

/** Stable consumer-facing statuses (ADR redesign §9.9). */
/** Case status transitions, after ADR redesign §8.2 (approved→closed is removed). */
const BASE_TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = {
  submitted: ['triage', 'under_review', 'rejected', 'duplicate', 'withdrawn'],
  // The same outgoing set as submitted: escalation changes where a case is looked at,
  // not what may happen to it. A narrower set here would be a second opinion about the
  // workflow, which is what this table exists to be the only one of.
  escalated: ['triage', 'under_review', 'rejected', 'duplicate', 'withdrawn'],
  triage: ['under_review', 'need_info', 'approved', 'rejected', 'duplicate', 'withdrawn'],
  under_review: ['need_info', 'approved', 'rejected', 'closure_review', 'withdrawn'],
  need_info: ['under_review', 'approved', 'rejected', 'withdrawn'],
  approved: ['closure_review'],
  closure_review: ['closed', 'under_review'],
  closed: [],
  rejected: [],
  duplicate: [],
  withdrawn: [],
};

interface StageRule {
  currentStage: string;
  responsibleDepartment: Department;
  nextAction: string;
}

/**
 * The stage/department/next-action mapping from ADR redesign §7. Each rule is
 * keyed by a compact discriminator resolved in {@link evaluate}; conditions not
 * expressible in a flat table (e.g. "triage with a pending incident") are
 * handled before the table lookup.
 */
const STAGE_RULES: Record<string, StageRule> = {
  submitted: {
    currentStage: 'intake_review',
    responsibleDepartment: 'customer_service',
    nextAction: 'Review the submission for completeness and begin triage.',
  },
  triage: {
    currentStage: 'triage',
    responsibleDepartment: 'customer_service',
    nextAction: 'Resolve product or evidence anomalies.',
  },
  compliance_review: {
    currentStage: 'compliance_review',
    responsibleDepartment: 'compliance',
    nextAction: 'Complete the safety incident reportability review.',
  },
  under_review: {
    currentStage: 'case_review',
    responsibleDepartment: 'customer_service',
    nextAction: 'Complete product, evidence, and risk assessment.',
  },
  need_info: {
    currentStage: 'awaiting_consumer_information',
    responsibleDepartment: 'customer_service',
    nextAction: 'Wait for and verify requested additional information.',
  },
  resolution_approval: {
    currentStage: 'resolution_approval',
    responsibleDepartment: 'customer_service',
    nextAction: 'Approve a Replacement or Refund resolution.',
  },
  replacement_processing: {
    currentStage: 'replacement_processing',
    responsibleDepartment: 'logistics',
    nextAction: 'Process the replacement in the external fulfillment system.',
  },
  refund_processing: {
    currentStage: 'refund_processing',
    responsibleDepartment: 'finance',
    nextAction: 'Process the refund via Refund Export in the external system.',
  },
  closure_review: {
    currentStage: 'closure_review',
    responsibleDepartment: 'compliance',
    nextAction: 'Verify closure conditions.',
  },
  completed: {
    currentStage: 'completed',
    responsibleDepartment: 'none',
    nextAction: 'None',
  },
  final: {
    currentStage: 'final',
    responsibleDepartment: 'none',
    nextAction: 'None',
  },
};

type StageKey = keyof typeof STAGE_RULES;

/**
 * Statuses where an open safety review outranks the ordinary intake stage.
 *
 * `submitted` is included deliberately: an injury/hazard case must be visible in
 * the compliance queue from the moment it is submitted, not once customer
 * service moves it along. Routing that depended on an earlier transition was the
 * reason a clean "yes" submission (status `submitted`) sat with customer service
 * while its reportability review was already pending.
 */
// Every status a case can be in while its reportability review is still open. The
// override this set drives is the second axis of the workflow: it says "with
// compliance" without taking the status field away from the pipeline. `escalated`
// belongs here for the same reason `triage` does — an incident reported by a consumer
// who could not confirm the product is `triage` for the product and with compliance
// for the safety question at the same time.
const PENDING_REVIEW_OVERRIDE_STATUSES: ReadonlySet<CaseStatus> = new Set([
  'submitted',
  'escalated',
  'triage',
  'under_review',
]);

function isIncidentPending(state: WorkflowCaseState): boolean {
  return state.incidentFlag && state.reportabilityStatus === 'pending';
}

function resolutionExternallyCompleted(state: WorkflowCaseState): boolean {
  return state.resolution?.status === 'externally_completed';
}

/**
 * Resolve the stage key for the ADR §7 table, applying the two conditional
 * overrides (pending incident → compliance_review; approved with no approved
 * resolution → resolution_approval; approved with an approved resolution →
 * replacement/refund processing).
 */
function stageKey(state: WorkflowCaseState): StageKey {
  if (isIncidentPending(state) && PENDING_REVIEW_OVERRIDE_STATUSES.has(state.caseStatus)) {
    return 'compliance_review';
  }
  switch (state.caseStatus) {
    case 'submitted':
    case 'escalated':
      // `escalated` is the parallel of `submitted`. While its review is open the
      // override above already sent it to compliance; once the review is closed the
      // case is an ordinary submitted one and its stage says so. It is named here
      // rather than left to the tail, because the tail means "nothing more will
      // happen" — which is exactly what an escalated case is not.
      return 'submitted';
    case 'triage':
      return 'triage';
    case 'under_review':
      return 'under_review';
    case 'need_info':
      return 'need_info';
    case 'approved': {
      const resolutionStatus = state.resolution?.status ?? null;
      if (resolutionStatus === 'approved') {
        return state.resolution?.approvedType === 'refund'
          ? 'refund_processing'
          : 'replacement_processing';
      }
      if (resolutionStatus === 'externally_completed') return 'closure_review';
      return 'resolution_approval';
    }
    case 'closure_review':
      return 'closure_review';
    case 'closed':
      return 'completed';
    case 'rejected':
    case 'duplicate':
    case 'withdrawn':
      return 'final';
    default: {
      // Exhaustive by type: adding a status without deciding its stage is a compile
      // error, not a case that quietly reads as finished. That is how an escalated
      // case used to look — `final`, i.e. nothing left to do — the moment its review
      // was not pending, and nothing in the code said so.
      const unhandled: never = state.caseStatus;
      throw new Error(`No stage is defined for case status "${String(unhandled)}".`);
    }
  }
}

/** Case status transitions after the ADR §8.2 closure gates are applied. */
function allowedCaseTransitions(state: WorkflowCaseState): {
  actions: string[];
  blocking: string[];
} {
  const base = [...BASE_TRANSITIONS[state.caseStatus]];
  const blocking: string[] = [];

  // approved → closure_review requires resolution externally_completed.
  if (state.caseStatus === 'approved' && base.includes('closure_review')) {
    if (!resolutionExternallyCompleted(state)) {
      base.splice(base.indexOf('closure_review'), 1);
      blocking.push(BLOCKING_REASONS.RESOLUTION_NOT_EXTERNALLY_COMPLETED);
    }
  }

  // closure_review → closed requires resolution done + reportability closed.
  if (state.caseStatus === 'closure_review' && base.includes('closed')) {
    let closedAllowed = true;
    if (!resolutionExternallyCompleted(state)) {
      closedAllowed = false;
      blocking.push(BLOCKING_REASONS.RESOLUTION_NOT_EXTERNALLY_COMPLETED);
    }
    if (isIncidentPending(state)) {
      closedAllowed = false;
      blocking.push(BLOCKING_REASONS.REPORTABILITY_PENDING);
    }
    if (!closedAllowed) base.splice(base.indexOf('closed'), 1);
  }

  return { actions: base.map((s) => `transition:${s}`), blocking };
}

function approvalBlock(state: WorkflowCaseState): string | null {
  if (state.resolution?.status !== 'requested') return null;
  return (
    state.resolutionPolicy?.blockingReason ??
    (state.resolutionPolicy?.reviewReason
      ? BLOCKING_REASONS.RESOLUTION_POLICY_REVIEW_REQUIRED
      : null) ??
    (!state.resolutionPolicy ||
    state.resolutionPolicy.status !== 'ready' ||
    !state.resolutionPolicy.allowedApprovalTypes.length
      ? 'campaign_remedy_unavailable'
      : null)
  );
}

/** Resolution actions available from the current resolution status. */
function resolutionActions(state: WorkflowCaseState): string[] {
  switch (state.resolution?.status ?? null) {
    case 'requested':
      return approvalBlock(state)
        ? ['resolution:cancel']
        : ['resolution:approve', 'resolution:cancel'];
    case 'approved':
      if (
        state.resolution?.workflowVersion === 'no_return_v1' &&
        state.resolution.approvedType === 'replacement'
      )
        return ['resolution:cancel'];
      // Only a replacement can (and must) be recorded as shipped before its
      // external completion; refunds complete without a shipment fact.
      return state.resolution?.approvedType === 'replacement'
        ? ['resolution:ship', 'resolution:complete', 'resolution:cancel']
        : ['resolution:complete', 'resolution:cancel'];
    default:
      return [];
  }
}

/** Consumer-facing status (ADR redesign §9.9). */
/**
 * What the consumer is being told, which is not this module's vocabulary to decide.
 *
 * This used to be a second switch over the same statuses, and it had drifted from the one
 * that actually serves the consumer API: it called a closed case `completed` even with no
 * remedy approved, an `approved` case `in_review` while its resolution was still being
 * decided, and — worst of the three — it told an operator that a duplicate claim was
 * `closed` while the consumer was being told `not_approved`. Two mappings of one fact is
 * how that happens; the fix is one mapping, owned by the module that publishes the
 * vocabulary to consumers.
 */
function publicStatus(state: WorkflowCaseState): PublicCaseStatus {
  return mapToPublicCaseState(state.caseStatus, {
    status: state.resolution?.status ?? null,
    requestedType: state.resolution?.requestedType ?? null,
    approvedType: state.resolution?.approvedType ?? null,
  }).publicStatus;
}

/**
 * The policy's single entry point (ADR redesign §5.2). Pure and side-effect
 * free: same inputs always produce the same snapshot.
 */
export function evaluate(state: WorkflowCaseState): WorkflowSnapshot {
  // stageKey only ever returns a key present in STAGE_RULES; the assertion keeps
  // `noUncheckedIndexedAccess` happy without weakening the return type.
  const stage = stageKey(state);
  const rule = STAGE_RULES[stage]!;
  const transitions = allowedCaseTransitions(state);

  const block = approvalBlock(state);
  const types = state.resolutionPolicy?.allowedApprovalTypes ?? [];
  const nextAction =
    stage === 'resolution_approval' && block
      ? 'Verify the campaign remedy configuration and the recorded request before approval.'
      : stage === 'resolution_approval' && types.length === 1
        ? `Approve a ${types[0] === 'replacement' ? 'Replacement' : 'Refund'} resolution.`
        : rule.nextAction;
  return {
    currentStage: rule.currentStage,
    responsibleDepartment: rule.responsibleDepartment,
    nextAction,
    allowedActions: [...transitions.actions, ...resolutionActions(state)],
    blockingReasons: [...transitions.blocking, ...(block ? [block] : [])],
    publicStatus: publicStatus(state),
  };
}
