import { buildCarrierHomepageUrl, buildCarrierTrackingUrl } from './tracking-link.js';
import type { ReplacementItem, ReplacementPublicView, TrackingCarrier } from './types.js';
export interface ProjectionState {
  caseStatus: string;
  workflowVersion: string | null;
  status: string;
  approvedType: string | null;
  replacementItems: ReplacementItem[] | null;
  shipmentId: string | null;
  carrierCode: string | null;
  carrierName: string | null;
  trackingNumber: string | null;
  shippedAt: Date | string | null;
}
export function projectReplacement(
  s: ProjectionState,
  carrier?: TrackingCarrier | null,
): ReplacementPublicView | null {
  if (
    s.approvedType !== 'replacement' ||
    ['withdrawn', 'rejected', 'duplicate'].includes(s.caseStatus) ||
    s.status === 'cancelled'
  )
    return null;
  if (s.workflowVersion !== 'no_return_v1')
    return { fulfillmentStatus: 'legacy_review', items: [], shipment: null };
  const shipped = Boolean(
    s.shipmentId && s.carrierCode && s.carrierName && s.trackingNumber && s.shippedAt,
  );
  if (
    !shipped &&
    (s.caseStatus === 'closed' || !['approved', 'closure_review'].includes(s.caseStatus))
  )
    return null;
  return {
    fulfillmentStatus: shipped ? 'shipped' : 'pending',
    items: (s.replacementItems ?? []).map((i) => ({
      name: i.replacementName,
      quantity: i.quantity,
    })),
    shipment: shipped
      ? {
          carrierCode: s.carrierCode!,
          carrierName: s.carrierName!,
          trackingNumber: s.trackingNumber!,
          shippedAt: new Date(s.shippedAt!).toISOString(),
          trackingUrl: carrier ? buildCarrierTrackingUrl(carrier, s.trackingNumber!) : null,
          trackingHomepageUrl: carrier ? buildCarrierHomepageUrl(carrier) : null,
        }
      : null,
  };
}
