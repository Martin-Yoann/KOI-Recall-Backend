import type { ResolutionPolicy } from '../resolutions/campaign-remedy-policy.js';
import type { StaffRole } from '../staff/permissions.js';
import type {
  CaseResolution,
  ApproveResolutionInput,
  CompleteResolutionInput,
  CancelResolutionInput,
  RecordShipmentInput,
} from '../resolutions/service.js';
import type { WorkflowSnapshot } from '../workflow/policy.js';

/**
 * The operational queues an admin can inspect. Single source of truth lives in
 * the backend (QUEUE_STATUS in drizzle-admin-service); the front-end renders
 * only what the API returns.
 *
 * - standard      — new submissions awaiting intake review (submitted)
 * - manual_review — cases under active human review (triage + under_review)
 * - need_info     — waiting on the consumer to respond (need_info)
 * - decision      — a decision is due: approve/reject during review, or the
 *                   resolution workflow after an approval (under_review + approved)
 * - closure       — closure review is pending (closure_review)
 * - incident      — any non-terminal case flagged as an injury/safety incident
 */
export type AdminQueue =
  'standard' | 'manual_review' | 'incident' | 'need_info' | 'decision' | 'closure';

export interface AdminCaseSummary {
  caseReference: string;
  status: string;
  subtype: string;
  incidentFlag: boolean;
  submittedAt: string;
  resolution?: Pick<CaseResolution, 'requestedType' | 'approvedType' | 'status'> | null;
  workflow?: WorkflowSnapshot;
}

export interface ListCasesFilter {
  queue?: AdminQueue;
  status?: string;
  resolutionType?: 'replacement' | 'refund';
  resolutionStatus?: 'requested' | 'approved' | 'externally_completed' | 'cancelled';
  incident?: boolean;
  /** Case-reference / subtype substring match (case-insensitive). */
  search?: string;
  limit: number;
  /** Opaque cursor from a previous page (see buildCaseListCursor). */
  cursor?: string;
}

/** A stable, forward-only cursor over (submittedAt, id) — opaque to callers. */
export function buildCaseListCursor(submittedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ s: submittedAt.toISOString(), i: id }), 'utf8').toString(
    'base64url',
  );
}

/** Decodes a case-list cursor; returns null when malformed. */
export function parseCaseListCursor(cursor: string): { submittedAt: Date; id: string } | null {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: string;
      i?: string;
    };
    if (!raw?.s || !raw?.i) return null;
    const submittedAt = new Date(raw.s);
    if (Number.isNaN(submittedAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(raw.i)) return null;
    return { submittedAt, id: raw.i };
  } catch {
    return null;
  }
}

export interface CaseListPage {
  cases: AdminCaseSummary[];
  /** Total rows matching the current filters (not just this page). */
  total: number;
  /** Cursor for the next page; null when exhausted. */
  nextCursor: string | null;
}

/**
 * Why a case is escalated. Separate from `incidents.event_types` on purpose — an
 * incident can report an ingestion with nothing battery-related about it, and a case can
 * go to legal with no incident at all.
 *
 * All seven PRD 3.4.1 classifications are represented; `other` stays for what
 * does not fit a named category.
 */
export const CASE_ESCALATION_CATEGORIES = [
  'injury',
  'battery_ingestion',
  'legal',
  'regulator',
  'media',
  'suspected_fraud',
  'data_privacy',
  'other',
] as const;

export type CaseEscalationCategory = (typeof CASE_ESCALATION_CATEGORIES)[number];

/**
 * The escalation categories that owe a completed reportability review before the
 * case may close, even when the case has no incident record (A16). These are the
 * plan's five report-gated classifications; suspected fraud and data privacy are
 * escalation classifications without a reportability sign-off — for them the
 * open-escalation gate alone applies.
 */
export const REVIEW_REQUIRED_ESCALATION_CATEGORIES = [
  'injury',
  'battery_ingestion',
  'legal',
  'regulator',
  'media',
] as const;

/** One escalation of a case: why it left the standard path, and what closed it. */
export interface CaseEscalationRow {
  id: string;
  category: CaseEscalationCategory;
  reason: string;
  openedAt: string;
  openedByStaffUserId: string | null;
  closedAt: string | null;
  closedByStaffUserId: string | null;
  closureEvidence: string | null;
  reviewId: string | null;
}

export interface OpenCaseEscalationInput {
  caseReference: string;
  category: CaseEscalationCategory;
  reason: string;
  /** The reportability review it rests on, when it rests on one. */
  reviewId?: string;
  actorStaffUserId: string;
}

export interface CloseCaseEscalationInput {
  escalationId: string;
  /** What closed it: a receipt, a decision letter, a regulator reference. */
  closureEvidence: string;
  actorStaffUserId: string;
}

export interface CloseReportabilityReviewInput {
  outcome: 'filed' | 'documented_non_reportable';
  reviewerId: string;
  rationale: string;
  /** Required when outcome = filed. */
  cpscReference?: string;
  /**
   * The date the filing was actually made, ISO 8601, supplied by the operator.
   * Required when outcome = filed: when this row is written is a different fact,
   * and it is already recorded as `decisionAt`. A filing entered a week after the
   * fact must not read as having been made on the day someone typed it in.
   */
  filedAt?: string;
  /**
   * What the filing rests on — the receipt, the acknowledgement, the submission
   * confirmation. Required when outcome = filed, encrypted at rest, and write-only
   * for now, exactly like `rationale`.
   */
  filingEvidence?: string;
}

/**
 * ADR-0004 §2.3: which PII tier the caller saw. `masked` means PII fields went
 * through `pii-masking.ts`; `raw` means they were decrypted in plaintext (and
 * the caller must have written a `pii.view_raw` audit event).
 */
export type PiiTier = 'masked' | 'raw';

/** The masked shape for a consumer field in a case detail view. */
export interface CaseDetailConsumer {
  piiTier: PiiTier;
  /**
   * The stored row exists but its ciphertext did not authenticate with the
   * configured key, so nothing could be read from it. Deliberately distinct
   * from the fields being absent: a reviewer must be able to tell "we cannot
   * read this" apart from "the consumer left it blank".
   */
  piiUnavailable?: boolean | undefined;
  firstName?: string | undefined;
  lastName?: string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  countryCode?: string | undefined;
  address?: Record<string, unknown> | undefined;
}

/** The recall campaign a case was submitted against (review context). */
export interface AdminCaseCampaign {
  slug: string;
  code: string;
  title?: string | undefined;
}

/**
 * A product the consumer claimed, with the identifiers the reviewer needs to
 * re-run the lot/date match. Non-PII by design (order numbers stay encrypted).
 */
export interface AdminCaseProduct {
  id: string;
  quantity: number;
  shape: string;
  flavor: string;
  lotCode: string;
  dateCode: string;
  purchaseChannel: string;
  purchaseDate?: string | null;
  /** Order number per the viewer's PII tier (masked keeps the last 4 chars). */
  orderNumber?: string | null;
  checkResult: string;
  identificationMode?: string | null;
  reasonCodes?: string[] | null;
  /** Purchase corroboration outcome, when purchase evidence was submitted. */
  purchaseCorroboration?: string | null;
  riskFlags?: string[] | null;
}

/** Evidence file metadata for a case. Never includes storage pathnames. */
export interface AdminCaseDocument {
  id: string;
  category: string;
  categorySlot?: number | null;
  originalFileName: string;
  declaredMimeType: string;
  sizeBytes: number;
  uploadStatus: string;
  scanStatus: string;
  uploadedAt?: string | null;
}

/** Short-lived blob access for one evidence file (image preview / download). */
export interface AdminDocumentAccess {
  documentId: string;
  fileName: string;
  contentType: string;
  url: string;
  downloadUrl: string;
}

/** The safety incident reported with a case, plus its reportability gate. */
export interface AdminCaseIncident {
  id: string;
  answer: string;
  eventTypes: string[];
  injurySeverity?: string | null;
  medicalTreatment?: string | null;
  usedAsIntended?: string | null;
  occurredAt?: string | null;
  occurredDateUnknown: boolean;
  companyObtainedAt: string;
  reportability: {
    id: string;
    status: string;
    cpscReference?: string | null;
    filedAt?: string | null;
  } | null;
  /**
   * Decrypted narrative — returned ONLY for the raw PII tier (the same read
   * that writes the `pii.view_raw` audit event). Masked viewers never see it.
   */
  narrative?: string | undefined;
  /**
   * Raw-tier injury detail. Same tier rule and audit coverage as `narrative`;
   * declared here so the shape the API actually returns is the declared one.
   */
  injuryDescription?: string | undefined;
  /**
   * Raw-tier "what other means" detail. Same tier rule and audit coverage as
   * `injuryDescription`.
   */
  failureModeOtherDescription?: string | undefined;
  /**
   * True when raw-tier narrative or injury detail could not be decrypted, so
   * the raw view is incomplete rather than the incident simply having none.
   */
  piiUnavailable?: boolean | undefined;
}

/** Incident operations row: one incident joined to its case and review gate. */
export interface AdminIncidentSummary {
  id: string;
  caseReference: string;
  caseStatus: string;
  answer: string;
  eventTypes: string[];
  injurySeverity?: string | null;
  medicalTreatment?: string | null;
  /**
   * Structured capture (P0-4). These three are queue-visible so compliance can
   * triage without opening the case. `injuryDescription` is deliberately absent
   * from this shape — it is person-level free text and only reaches the raw-PII
   * detail view, keeping the broad list surface free of it.
   */
  failureMode?: string | null;
  medicalTreatmentReceived?: string | null;
  unitType?: string | null;
  occurredAt?: string | null;
  createdAt: string;
  reportability: {
    id: string;
    status: string;
    cpscReference?: string | null;
    filedAt?: string | null;
    decisionAt?: string | null;
  } | null;
}

export interface ListIncidentsFilter {
  /** Case-reference substring match (case-insensitive). */
  search?: string;
  severity?: string;
  reportabilityStatus?: 'pending' | 'filed' | 'documented_non_reportable';
  limit: number;
  /** Opaque cursor from a previous page (see buildIncidentCursor). */
  cursor?: string;
}

export interface IncidentListPage {
  incidents: AdminIncidentSummary[];
  total: number;
  nextCursor: string | null;
}

/** A stable, forward-only cursor over (createdAt, id) — opaque to callers. */
export function buildIncidentCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString(
    'base64url',
  );
}

/** Decodes an incident cursor; returns null when malformed. */
export function parseIncidentCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: string;
      i?: string;
    };
    if (!raw?.c || !raw?.i) return null;
    const createdAt = new Date(raw.c);
    if (Number.isNaN(createdAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(raw.i)) return null;
    return { createdAt, id: raw.i };
  } catch {
    return null;
  }
}

/** A single incident's review history (audit trail filtered to this incident). */
export interface IncidentDetailView {
  incident: AdminIncidentSummary;
  caseReference: string;
  caseStatus: string;
  /** Incident-linked audit events (reportability + incident actions). */
  reviewEvents: Array<{
    id: string;
    action: string;
    actorRole: string | null;
    outcome: string;
    reasonCode?: string | null;
    occurredAt: string;
  }>;
}

/** Campaign overview row for the intake surface (read-only). */
export interface AdminCampaignSummary {
  id: string;
  slug: string;
  code: string;
  status: string;
  launchAt?: string | null;
  closeAt?: string | null;
  title?: string | undefined;
  caseCount: number;
}

/** Full case detail (ADR-0004 B8), with PII tier decided by the viewer's role. */
export interface AdminCaseDetail {
  resolutionPolicy?: ResolutionPolicy;
  caseReference: string;
  status: string;
  subtype: string;
  incidentFlag: boolean;
  submittedAt: string;
  assignedToStaffUserId: string | null;
  assignedAt: string | null;
  campaign?: AdminCaseCampaign;
  products?: AdminCaseProduct[];
  documents?: AdminCaseDocument[];
  incident?: AdminCaseIncident | null;
  /**
   * The case-level reportability review, present only when the case has NO
   * incident record but owes a review anyway (a review-required escalation, A16).
   * Incident cases carry theirs inside `incident.reportability` instead.
   */
  reportability?: {
    id: string;
    status: string;
    cpscReference?: string | null;
    filedAt?: string | null;
  } | null;
  consumer: CaseDetailConsumer;
  resolution?: CaseResolution | null;
  disposalTaskId?: string | null;
  workflow?: WorkflowSnapshot;
  events?: Array<{
    id: string;
    eventType: string;
    actorType: string;
    actorId: string | null;
    data: Record<string, unknown>;
    occurredAt: string;
  }>;
}

export interface GetCaseDetailInput {
  caseReference: string;
  /** The resolved role of the viewer — gates `piiLevel: 'raw'` requests. */
  viewerRole: StaffRole;
  viewerPermissions?: readonly string[];
  /**
   * Requested PII tier. Detail reads are masked unless the caller explicitly
   * asks for raw; a raw request is honored only when `viewerRole` holds the
   * raw-PII permission (every honored raw read is audited as `pii.view_raw`).
   */
  piiLevel: 'masked' | 'raw';
}

/**
 * Single-role admin surface (T8/O10): case viewing, operational queues, full
 * export, and the reportability-close gate. All operations are read-heavy
 * except closing a reportability review, which is the auditable "reporting
 * obligation closed" transition.
 */
export interface AdminService {
  /**
   * Cursor-paginated case list. Returns the page plus the total matching rows
   * and an opaque next-page cursor; callers that ignore them keep working
   * with the first page (backward compatible).
   */
  listCases(filter: ListCasesFilter): Promise<CaseListPage>;

  /**
   * Incident operations list: every incident joined to its case reference and
   * reportability gate (case.queue.read). Server-side cursor pagination with
   * optional case-reference search and reportability/severity filters.
   */
  listIncidents(filter?: ListIncidentsFilter): Promise<IncidentListPage>;

  /** A single incident joined to its case + reportability review history. */
  getIncidentDetail(id: string): Promise<IncidentDetailView | null>;

  /** Read-only campaign overview with case counts (case.queue.read). */
  listCampaigns(): Promise<AdminCampaignSummary[]>;

  /** Full case export for archive/reporting (T8/O10: complete export). */
  exportCases(): Promise<AdminCaseSummary[]>;

  /**
   * Closes a reportability review: pending -> filed (requires cpscReference, the
   * operator-supplied `filedAt`, and `filingEvidence`) or documented_non_reportable.
   * The decision is recorded with the reviewer id and rationale, satisfying the
   * reportability obligation gate.
   */
  closeReportabilityReview(reviewId: string, input: CloseReportabilityReviewInput): Promise<void>;

  /**
   * ADR-0004 B8: case detail with two-tier PII. Raw PII is returned only when
   * `piiLevel: 'raw'` is requested and `viewerRole` permits it. Returns null
   * when the case reference does not exist.
   */
  getCaseDetail(input: GetCaseDetailInput): Promise<AdminCaseDetail | null>;

  /** ADR-0004 B8: assign a case to a staff user. */
  assignCase(caseReference: string, staffUserId: string | null): Promise<void>;

  /**
   * ADR-0004 B8: transition a case status. Throws ClaimValidationError on an
   * illegal transition; ResourceNotFoundError if the case does not exist.
   * `note` is persisted on the transition event; transitioning to `need_info`
   * requires it (the consumer must be told what to provide).
   */
  transitionCaseStatus(
    caseReference: string,
    nextStatus: string,
    actorUserId: string,
    note?: string,
    /** ADMIN may bypass workflow transition preconditions. */
    bypassWorkflow?: boolean,
  ): Promise<void>;

  /** A case's escalations, open first. */
  listCaseEscalations(caseReference: string): Promise<CaseEscalationRow[]>;
  /** Opens an escalation. Refuses a reason too short to explain anything. */
  openCaseEscalation(input: OpenCaseEscalationInput): Promise<{ escalationId: string }>;
  /** Closes an escalation, recording what closed it. */
  closeCaseEscalation(input: CloseCaseEscalationInput): Promise<void>;

  /**
   * Mints short-lived access URLs for one evidence file of a case, verifying
   * the document belongs to the case. Returns null when either is not found.
   */
  getDocumentAccess?(
    caseReference: string,
    documentId: string,
  ): Promise<AdminDocumentAccess | null>;

  approveResolution?(
    caseReference: string,
    input: Omit<ApproveResolutionInput, 'caseId'>,
  ): Promise<CaseResolution>;
  completeResolution?(
    caseReference: string,
    input: Omit<CompleteResolutionInput, 'caseId'>,
  ): Promise<CaseResolution>;
  recordShipment?(
    caseReference: string,
    input: Omit<RecordShipmentInput, 'caseId'>,
  ): Promise<CaseResolution>;
  cancelResolution?(
    caseReference: string,
    input: Omit<CancelResolutionInput, 'caseId'>,
  ): Promise<CaseResolution>;
}
