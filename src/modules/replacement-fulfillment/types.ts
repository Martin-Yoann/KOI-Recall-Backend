import type { CaseResolution } from '../resolutions/service.js';
export interface ReplacementItem {
  lineId: string;
  replacementSku: string;
  replacementName: string;
  quantity: number;
}
export interface ReplacementPolicy {
  workflowVersion: 'no_return_v1';
  returnRequired: false;
  replacementSku?: string;
  replacementName?: string;
  quantityRule?: 'approved_quantity';
  defaultCarrierCode: string | null;
}
export interface TrackingCarrier {
  code: string;
  name: string;
  officialHosts: string[];
  trackingUrlTemplate: string | null;
  trackingHomepageUrl: string | null;
}
export interface ReplacementPublicView {
  fulfillmentStatus: 'pending' | 'shipped' | 'legacy_review';
  items: Array<{ name: string; quantity: number }>;
  shipment: null | {
    carrierCode: string;
    carrierName: string;
    trackingNumber: string;
    shippedAt: string;
    trackingUrl: string | null;
    trackingHomepageUrl: string | null;
  };
}
export interface NormalizedShipmentRow {
  rowNumber: number;
  caseReference: string;
  carrierCode: string;
  trackingNumber: string;
  shippedAt: string;
  shippedAtProvided: boolean;
  expectedVersion: number;
  manifestDigest: string;
}

export interface ShipmentWriteResult {
  outcome: 'recorded' | 'unchanged';
  resolution: CaseResolution;
  shipmentId: string;
  shipmentRevision: number;
}
