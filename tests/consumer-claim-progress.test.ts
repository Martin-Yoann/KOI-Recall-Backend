import { describe, expect, it } from 'vitest';
import { consumerClaimProgress } from '../src/modules/cases/consumer-claim-progress.js';
import type { InternalCaseStatus } from '../src/modules/cases/public-status.js';
const shipped = new Date('2026-01-02T12:00:00Z'),
  closed = new Date('2026-01-06T15:00:00Z');
const replacement = {
  workflowVersion: 'no_return_v1',
  shipmentId: 'shipment',
  requestedType: 'replacement' as const,
  approvedType: 'replacement' as const,
  status: 'externally_completed' as const,
  completedAt: shipped,
};
const event = (at = closed) => ({
  eventType: 'case.status.transitioned',
  data: { previousStatus: 'closure_review', nextStatus: 'closed' },
  occurredAt: at,
});
describe('R4: consumer fulfillment and case closure are independent facts', () => {
  it.each(['approved', 'closure_review'] as const)(
    'does not mark a shipped %s case resolved or closed',
    (caseStatus) => {
      expect(
        consumerClaimProgress({ caseStatus, resolution: replacement, events: [event()] }),
      ).toEqual({ status: 'remedy_issued', fulfillmentCompletedAt: shipped.toISOString() });
    },
  );
  it('uses the actual closing event rather than the earlier fulfillment completion', () => {
    expect(
      consumerClaimProgress({ caseStatus: 'closed', resolution: replacement, events: [event()] }),
    ).toEqual({
      status: 'resolved',
      caseClosedAt: closed.toISOString(),
      resolutionDate: closed.toISOString(),
      fulfillmentCompletedAt: shipped.toISOString(),
    });
  });
  it('does not invent a closing date when a closed case has no reliable event', () => {
    expect(
      consumerClaimProgress({ caseStatus: 'closed', resolution: replacement, events: [] }),
    ).toEqual({ status: 'resolved', fulfillmentCompletedAt: shipped.toISOString() });
  });
  it('takes the latest actual closure and does not mutate input events', () => {
    const events = [event(closed), event(shipped)];
    expect(
      consumerClaimProgress({ caseStatus: 'closed', resolution: replacement, events }).caseClosedAt,
    ).toBe(closed.toISOString());
    expect(events[0]!.occurredAt).toBe(closed);
  });
  it.each(['replacement', 'refund'] as const)(
    'preserves legacy %s fulfillment without treating it as case closure',
    (type) => {
      const resolution = {
        ...replacement,
        workflowVersion: null,
        shipmentId: null,
        requestedType: type,
        approvedType: type,
      };
      expect(consumerClaimProgress({ caseStatus: 'approved', resolution, events: [] })).toEqual({
        status: 'remedy_issued',
        fulfillmentCompletedAt: shipped.toISOString(),
      });
      expect(
        consumerClaimProgress({ caseStatus: 'closed', resolution, events: [event()] }),
      ).toMatchObject({
        status: 'resolved',
        caseClosedAt: closed.toISOString(),
        fulfillmentCompletedAt: shipped.toISOString(),
      });
    },
  );
  it('keeps a neutral closure when there is no Resolution or no no-return shipment', () => {
    expect(
      consumerClaimProgress({
        caseStatus: 'closed',
        resolution: { status: null, requestedType: null, approvedType: null },
        events: [event()],
      }),
    ).toEqual({
      status: 'closed',
      caseClosedAt: closed.toISOString(),
      resolutionDate: closed.toISOString(),
    });
    expect(
      consumerClaimProgress({
        caseStatus: 'closed',
        resolution: { ...replacement, shipmentId: null },
        events: [event()],
      }).status,
    ).toBe('closed');
  });
  it.each(['under_review', 'need_info', 'rejected', 'duplicate', 'withdrawn'] as const)(
    'does not reuse an earlier closure for current %s',
    (caseStatus: InternalCaseStatus) => {
      const projected = consumerClaimProgress({
        caseStatus,
        resolution: replacement,
        events: [event()],
      });
      expect(projected).not.toHaveProperty('caseClosedAt');
      expect(projected).not.toHaveProperty('resolutionDate');
    },
  );
  it('ignores invalid timestamps and unfinished resolution timestamps', () => {
    const result = consumerClaimProgress({
      caseStatus: 'closed',
      resolution: { ...replacement, status: 'approved', completedAt: new Date('invalid') },
      events: [event(new Date('invalid'))],
    });
    expect(result).toEqual({ status: 'resolved' });
  });
});
