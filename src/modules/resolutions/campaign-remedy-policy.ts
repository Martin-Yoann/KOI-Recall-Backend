import { ClaimValidationError } from '../../shared/errors.js';

export type ApprovalType = 'replacement' | 'refund';
export interface ResolutionPolicy {
  campaignVersionId: string;
  status: 'ready' | 'blocked';
  allowedApprovalTypes: ApprovalType[];
  blockingReason: 'campaign_remedy_unavailable' | 'unsupported_campaign_remedy' | null;
  reviewReason: 'requested_type_mismatch' | 'approved_type_mismatch' | null;
}

export function resolutionTypeForRemedyCode(code: string): ApprovalType {
  if (code === 'refund') return 'refund';
  if (['replacement', 'repair', 'voucher'].includes(code)) return 'replacement';
  throw new ClaimValidationError(`The remedy "${code}" is not one this claim ledger can fulfil.`);
}

export function deriveResolutionPolicy(input: {
  campaignVersionId: string;
  activeRemedyCodes: readonly string[];
  requestedType: ApprovalType | null;
  approvedType: ApprovalType | null;
}): ResolutionPolicy {
  const base = { campaignVersionId: input.campaignVersionId, reviewReason: null };
  if (!input.activeRemedyCodes.length)
    return {
      ...base,
      status: 'blocked',
      allowedApprovalTypes: [],
      blockingReason: 'campaign_remedy_unavailable',
    };
  if (
    input.activeRemedyCodes.some(
      (code) => !['replacement', 'repair', 'voucher', 'refund'].includes(code),
    )
  )
    return {
      ...base,
      status: 'blocked',
      allowedApprovalTypes: [],
      blockingReason: 'unsupported_campaign_remedy',
    };
  const types = new Set(input.activeRemedyCodes.map(resolutionTypeForRemedyCode));
  const allowedApprovalTypes = (['replacement', 'refund'] as const).filter((type) =>
    types.has(type),
  );
  return {
    ...base,
    status: 'ready',
    allowedApprovalTypes,
    blockingReason: null,
    reviewReason:
      input.approvedType && !types.has(input.approvedType)
        ? 'approved_type_mismatch'
        : input.requestedType && !types.has(input.requestedType)
          ? 'requested_type_mismatch'
          : null,
  };
}
