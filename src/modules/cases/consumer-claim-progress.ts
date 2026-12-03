import {
  mapToPublicCaseState,
  type InternalCaseStatus,
  type PublicResolutionInput,
} from './public-status.js';
import type { PublicCaseStatus } from '../../contracts/toc.js';

const ACCOUNT_STATUSES = {
  received: 'submitted',
  in_review: 'under_review',
  action_required: 'action_required',
  resolution_approved: 'remedy_issued',
  resolution_in_progress: 'remedy_issued',
  completed: 'resolved',
  closed: 'closed',
  not_approved: 'rejected',
} as const satisfies Record<PublicCaseStatus, string>;
export type ConsumerClaimStatus = (typeof ACCOUNT_STATUSES)[PublicCaseStatus];
interface ProgressInput {
  caseStatus: InternalCaseStatus;
  resolution: PublicResolutionInput & { completedAt?: Date | null };
  events: Array<{ eventType: string; occurredAt: Date; data: Record<string, unknown> }>;
}
/** Closure is evidenced by a case transition, never by fulfillment or updated_at. */
export function consumerClaimProgress(input: ProgressInput) {
  const publicState = mapToPublicCaseState(input.caseStatus, input.resolution);
  const closure =
    input.caseStatus === 'closed'
      ? input.events
          .filter(
            (e) =>
              e.eventType === 'case.status.transitioned' &&
              e.data.nextStatus === 'closed' &&
              Number.isFinite(e.occurredAt.getTime()),
          )
          .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())[0]
      : undefined;
  const completed = input.resolution.completedAt;
  return {
    status: ACCOUNT_STATUSES[publicState.publicStatus],
    ...(closure
      ? {
          caseClosedAt: closure.occurredAt.toISOString(),
          resolutionDate: closure.occurredAt.toISOString(),
        }
      : {}),
    ...(input.resolution.status === 'externally_completed' &&
    completed &&
    Number.isFinite(completed.getTime())
      ? { fulfillmentCompletedAt: completed.toISOString() }
      : {}),
  };
}
