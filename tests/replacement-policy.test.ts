import { describe, it, expect } from 'vitest';
import {
  replacementItemsSchema,
  trackingNumberSchema,
} from '../src/contracts/replacement-fulfillment.js';
import { evaluateReplacement } from '../src/modules/replacement-fulfillment/policy.js';
import { buildCarrierTrackingUrl } from '../src/modules/replacement-fulfillment/tracking-link.js';
import { projectReplacement } from '../src/modules/replacement-fulfillment/projection.js';
import {
  defaultAccessPolicy,
  readAccessPolicy,
  effectivePermissions,
} from '../src/modules/staff/access-policy.js';
const item = {
  lineId: '00000000-0000-4000-8000-000000000001',
  replacementSku: 'NEW',
  replacementName: 'Replacement product',
  quantity: 2,
};
const carrier = {
  code: 'test',
  name: 'Test',
  officialHosts: ['carrier.example'],
  trackingUrlTemplate: 'https://carrier.example/track?number={trackingNumber}',
  trackingHomepageUrl: 'https://carrier.example/track',
};
describe('single SKU replacement policy', () => {
  it('requires exactly one confirmed SKU and explicit integer quantity', () => {
    expect(replacementItemsSchema.safeParse([item]).success).toBe(true);
    expect(
      replacementItemsSchema.safeParse([
        item,
        { ...item, lineId: '00000000-0000-4000-8000-000000000002' },
      ]).success,
    ).toBe(false);
    expect(replacementItemsSchema.safeParse([{ ...item, quantity: 0 }]).success).toBe(false);
  });
  it('preserves leading zeroes and rejects corrupted numbers', () => {
    expect(trackingNumberSchema.parse(' 001AbC ')).toBe('001AbC');
    for (const v of ['1.23E+12', '123 456', 'abc\u0000def'])
      expect(trackingNumberSchema.safeParse(v).success).toBe(false);
  });
  it('only links to exact official HTTPS hosts and encodes the number', () => {
    expect(buildCarrierTrackingUrl(carrier, '001/A?')).toBe(
      'https://carrier.example/track?number=001%2FA%3F',
    );
    for (const url of [
      'http://carrier.example/{trackingNumber}',
      'https://evil.example/{trackingNumber}',
      'https://carrier.example.evil.example/{trackingNumber}',
      'https://{trackingNumber}.carrier.example/track',
      '%%%{trackingNumber}',
    ])
      expect(buildCarrierTrackingUrl({ ...carrier, trackingUrlTemplate: url }, '001')).toBeNull();
  });
  it('does not grant old roles new privileges when adding names', () => {
    const p = defaultAccessPolicy();
    delete (p.permissionNames as Record<string, string>)['replacement.export'];
    const old = readAccessPolicy(p);
    expect(old.permissionNames['replacement.export']).toBeTruthy();
    expect(effectivePermissions(old, 'ADMIN', false)).not.toContain('replacement.export');
    expect(effectivePermissions(old, 'ADMIN', true)).toContain('replacement.export');
  });
  it('requires approval, an item and a complete contact', () => {
    const s = {
      caseStatus: 'approved',
      workflowVersion: 'no_return_v1',
      status: 'approved',
      approvedType: 'replacement',
      replacementItems: [item],
      shipmentId: null,
      contactValid: true,
    };
    expect(evaluateReplacement(s).shippable).toBe(true);
    expect(evaluateReplacement({ ...s, contactValid: false }).shippable).toBe(false);
    expect(evaluateReplacement({ ...s, replacementItems: null }).shippable).toBe(false);
    expect(evaluateReplacement({ ...s, caseStatus: 'closed' }).shippable).toBe(false);
  });
  it('never invents a shipment or exposes SKU or addresses', () => {
    const s = {
      caseStatus: 'approved',
      workflowVersion: 'no_return_v1',
      status: 'approved',
      approvedType: 'replacement',
      replacementItems: [item],
      shipmentId: null,
      carrierCode: null,
      carrierName: null,
      trackingNumber: null,
      shippedAt: null,
    };
    expect(projectReplacement({ ...s, caseStatus: 'closed' })).toBeNull();
    const view = projectReplacement(
      {
        ...s,
        status: 'externally_completed',
        shipmentId: 'shipment',
        carrierCode: 'test',
        carrierName: 'Test',
        trackingNumber: '001AbC',
        shippedAt: '2026-11-30T00:00:00Z',
      },
      carrier,
    );
    expect(view?.fulfillmentStatus).toBe('shipped');
    expect(JSON.stringify(view)).not.toContain('replacementSku');
  });
});
