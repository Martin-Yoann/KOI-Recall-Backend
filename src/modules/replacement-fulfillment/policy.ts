import { createHash } from 'node:crypto';
import type { ReplacementItem } from './types.js';
export interface ReplacementState {
  caseStatus: string;
  workflowVersion: string | null;
  status: string;
  approvedType: string | null;
  replacementItems: ReplacementItem[] | null;
  shipmentId: string | null;
  contactValid: boolean;
}
export function evaluateReplacement(s: ReplacementState) {
  const blockers: string[] = [];
  if (s.workflowVersion !== 'no_return_v1')
    return {
      stage: 'legacy_review',
      exportable: false,
      shippable: false,
      blockers: ['legacy_review'],
    };
  if (s.shipmentId) return { stage: 'shipped', exportable: false, shippable: false, blockers: [] };
  if (s.caseStatus !== 'approved' || s.status !== 'approved' || s.approvedType !== 'replacement')
    return { stage: 'inactive', exportable: false, shippable: false, blockers: ['not_approved'] };
  if (s.replacementItems?.length !== 1) blockers.push('replacement_item_required');
  if (!s.contactValid) blockers.push('delivery_contact_required');
  return {
    stage: blockers.length ? 'missing_info' : 'pending',
    exportable: blockers.length === 0,
    shippable: blockers.length === 0,
    blockers,
  };
}
export function manifestDigest(
  items: ReplacementItem[] | null,
  contactRevisionId: string | null,
): string {
  return createHash('sha256').update(JSON.stringify({ items, contactRevisionId })).digest('hex');
}
