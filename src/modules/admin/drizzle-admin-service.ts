import {
  readResolutionPolicy,
  readActiveRemedyCodesByVersionIds,
} from '../resolutions/campaign-remedy-policy-reader.js';
import {
  deriveResolutionPolicy,
  type ResolutionPolicy,
} from '../resolutions/campaign-remedy-policy.js';
import { and, asc, count, desc, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';

import { evaluate } from '../workflow/policy.js';

import type { DatabaseExecutor } from '../../db/client.js';
import {
  adminAuditEvents,
  campaignLocalizations,
  campaignVersions,
  caseEscalations,
  caseConsumers,
  caseEvents,
  caseResolutions,
  documentUploads,
  incidents,
  claimedProducts,
  disposalTasks,
  recallCampaigns,
  recallCases,
  reportabilityReviews,
} from '../../db/schema/index.js';
import type { PrivateBlobPort } from '../../platform/blob/port.js';
import type { SensitiveDataCryptoPort } from '../../platform/crypto/port.js';
import { consoleSafeLogger } from '../../platform/observability/logger.js';
import type { EmailTriggerService } from '../communications/email-trigger-service.js';
import {
  resolveCaseStatusEmail,
  transitionReasonRequiredMessage,
  transitionRequiresReason,
} from '../communications/case-status-emails.js';
import { piiTierFor } from '../staff/permissions.js';
import type {
  CaseResolution,
  ApproveResolutionInput,
  CompleteResolutionInput,
  CancelResolutionInput,
  RecordShipmentInput,
  CaseResolutionService,
} from '../resolutions/service.js';
import {
  ClaimValidationError,
  NotImplementedServiceError,
  ResourceNotFoundError,
} from '../../shared/errors.js';
import { maskAddress, maskEmail, maskName, maskOrderNumber, maskPhone } from './pii-masking.js';
import type {
  AdminCaseDetail,
  AdminCaseProduct,
  AdminCaseSummary,
  AdminCampaignSummary,
  AdminDocumentAccess,
  AdminIncidentSummary,
  AdminQueue,
  AdminService,
  CaseDetailConsumer,
  CaseListPage,
  CloseReportabilityReviewInput,
  GetCaseDetailInput,
  IncidentDetailView,
  IncidentListPage,
  ListCasesFilter,
  ListIncidentsFilter,
} from './service.js';
import {
  buildCaseListCursor,
  buildIncidentCursor,
  parseCaseListCursor,
  parseIncidentCursor,
} from './service.js';
import type {
  CaseEscalationRow,
  CloseCaseEscalationInput,
  OpenCaseEscalationInput,
} from './service.js';
import { REVIEW_REQUIRED_ESCALATION_CATEGORIES } from './service.js';

/**
 * Statuses that put a case in each operational queue. `incident` is special:
 * it matches ANY non-terminal incident-flagged case (see listCases below).
 * Single source of truth — the front-end must not re-derive these.
 */
type CaseStatus = (typeof recallCases.$inferSelect)['status'];
const QUEUE_STATUS: Record<AdminQueue, readonly CaseStatus[]> = {
  // `escalated` is listed with `submitted` so that switching the write path later does
  // not silently move incident cases out of the standard queue; the incident queue
  // already carries every non-terminal incident-flagged case, so today they appear in
  // both. Whether that is the right routing is a separate decision from this migration.
  standard: ['submitted', 'escalated'],
  manual_review: ['triage', 'under_review'],
  need_info: ['need_info'],
  decision: ['under_review', 'approved'],
  closure: ['closure_review'],
  incident: [],
};

/** Terminal statuses never belong to an operational queue. */
const TERMINAL_STATUSES: readonly CaseStatus[] = ['closed', 'rejected', 'duplicate', 'withdrawn'];

/**
 * The widest gap between two civil dates is 26 hours (UTC+14 to UTC-12), so a
 * filing date that far ahead can still be "today" for the operator who recorded
 * it. Anything beyond that is a date that has not happened yet.
 */
const FILED_AT_FUTURE_TOLERANCE_MS = 26 * 60 * 60 * 1000;

/**
 * Turns the operator's filing date into a timestamp. Exported so the boundary is
 * tested directly rather than only through a database round trip.
 */
export function parseFiledAt(value: string | undefined): Date {
  if (!value || value.trim().length === 0) {
    throw new ClaimValidationError(
      'filedAt is required when closing as filed: the date the filing was actually made.',
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ClaimValidationError('filedAt must be an ISO 8601 date.');
  }
  if (parsed.getTime() > Date.now() + FILED_AT_FUTURE_TOLERANCE_MS) {
    throw new ClaimValidationError('filedAt cannot be in the future.');
  }
  return parsed;
}

/**
 * Constructor dependencies for {@link DrizzleAdminService}. Grouped so the
 * optional capabilities are named at every construction site instead of
 * positional holes (`undefined, emailTrigger, ...`).
 */
export interface DrizzleAdminServiceDeps {
  db: DatabaseExecutor;
  crypto: SensitiveDataCryptoPort;
  /** Resolution lifecycle operations; absent → those endpoints answer 501. */
  resolutions?: CaseResolutionService;
  /** Document access authorization; absent → that endpoint answers 501. */
  blob?: PrivateBlobPort;
  /** Consumer email triggers; absent → transitions enqueue no notification. */
  emailTrigger?: EmailTriggerService;
  /** Consumer web app base URL for email links; config owns the default. */
  consumerWebBaseUrl: string;
}

/**
 * Single-role admin service (T8/O10): queues, export, and the
 * reportability-close gate. Read paths expose only non-PII summaries; the
 * export is the full archive for reporting obligations.
 */
export class DrizzleAdminService implements AdminService {
  private readonly db: DatabaseExecutor;
  private readonly crypto: SensitiveDataCryptoPort;
  private readonly resolutions: CaseResolutionService | undefined;
  private readonly blob: PrivateBlobPort | undefined;
  private readonly emailTrigger: EmailTriggerService | undefined;
  private readonly consumerWebBaseUrl: string;

  constructor(deps: DrizzleAdminServiceDeps) {
    this.db = deps.db;
    this.crypto = deps.crypto;
    this.resolutions = deps.resolutions;
    this.blob = deps.blob;
    this.emailTrigger = deps.emailTrigger;
    this.consumerWebBaseUrl = deps.consumerWebBaseUrl;
  }

  async listCases(filter: ListCasesFilter): Promise<CaseListPage> {
    const db = this.db;

    const filterConditions = [];
    if (filter.status) {
      filterConditions.push(eq(recallCases.status, filter.status as never));
    } else if (filter.queue) {
      if (filter.queue === 'incident') {
        // Any non-terminal case flagged as an injury/safety incident.
        filterConditions.push(eq(recallCases.incidentFlag, true));
        filterConditions.push(notInArray(recallCases.status, [...TERMINAL_STATUSES]));
      } else {
        const statuses = QUEUE_STATUS[filter.queue];
        filterConditions.push(inArray(recallCases.status, statuses));
      }
    }
    if (filter.search?.trim()) {
      const term = `%${filter.search.trim().toLowerCase()}%`;
      filterConditions.push(
        or(
          sql`lower(${recallCases.publicReference}) like ${term}`,
          sql`lower(${recallCases.subtype}::text) like ${term}`,
        ),
      );
    }
    const filterWhere = filterConditions.length > 0 ? and(...filterConditions) : undefined;

    // Forward-only cursor over (submittedAt desc, id desc). The id acts as a
    // unique tie-breaker so equal timestamps never skip or repeat rows.
    const cursor = filter.cursor ? parseCaseListCursor(filter.cursor) : null;
    let cursorCondition = null;
    if (filter.cursor && !cursor) {
      // Malformed cursor: return an empty page instead of erroring so a stale
      // client bookmark degrades gracefully.
      cursorCondition = sql`false`;
    } else if (cursor) {
      cursorCondition = or(
        lt(recallCases.submittedAt, cursor.submittedAt),
        and(eq(recallCases.submittedAt, cursor.submittedAt), lt(recallCases.id, cursor.id)),
      );
    }

    const pageWhere = cursorCondition
      ? filterWhere
        ? and(filterWhere, cursorCondition)
        : cursorCondition
      : filterWhere;

    const rows = await db
      .select({
        id: recallCases.id,
        campaignVersionId: recallCases.campaignVersionId,
        caseReference: recallCases.publicReference,
        status: recallCases.status,
        subtype: recallCases.subtype,
        incidentFlag: recallCases.incidentFlag,
        submittedAt: recallCases.submittedAt,
      })
      .from(recallCases)
      .where(pageWhere)
      .orderBy(desc(recallCases.submittedAt), desc(recallCases.id))
      .limit(filter.limit);

    // Total matching rows for the *filter* (cursor excluded) so the UI can
    // render "page x of total" without a second request.
    const [totalRow] = await db.select({ value: count() }).from(recallCases).where(filterWhere);
    const total = Number(totalRow?.value ?? 0);

    const remedyCodes = await readActiveRemedyCodesByVersionIds(
      db,
      rows.map((row) => row.campaignVersionId),
    );
    const cases = await Promise.all(
      rows.map(async (row): Promise<AdminCaseSummary> => {
        const [resolution] = await db
          .select({
            workflowVersion: caseResolutions.workflowVersion,
            requestedType: caseResolutions.requestedType,
            approvedType: caseResolutions.approvedType,
            status: caseResolutions.status,
          })
          .from(caseResolutions)
          .where(eq(caseResolutions.caseId, row.id))
          .limit(1);
        const policy = deriveResolutionPolicy({
          campaignVersionId: row.campaignVersionId,
          activeRemedyCodes: remedyCodes.get(row.campaignVersionId) ?? [],
          requestedType: resolution?.requestedType ?? null,
          approvedType: resolution?.approvedType ?? null,
        });
        const workflow = await this.workflowFor(row, undefined, policy, resolution ?? null);
        return {
          caseReference: row.caseReference,
          status: row.status,
          subtype: row.subtype,
          incidentFlag: row.incidentFlag,
          submittedAt: row.submittedAt.toISOString(),
          ...(resolution ? { resolution } : { resolution: null }),
          ...(workflow ? { workflow } : {}),
        };
      }),
    );

    // When a page fills the limit, look ahead by one row to know whether
    // another page exists (avoids a dangling "next" on the last page).
    let nextCursor: string | null = null;
    if (rows.length === filter.limit && rows.length > 0) {
      const last = rows[rows.length - 1]!;
      const [lookahead] = await db
        .select({ id: recallCases.id })
        .from(recallCases)
        .where(
          and(
            pageWhere,
            or(
              lt(recallCases.submittedAt, last.submittedAt),
              and(eq(recallCases.submittedAt, last.submittedAt), lt(recallCases.id, last.id)),
            ),
          ),
        )
        .limit(1);
      if (lookahead) {
        nextCursor = buildCaseListCursor(last.submittedAt, last.id);
      }
    }

    return { cases, total, nextCursor };
  }

  async exportCases(): Promise<AdminCaseSummary[]> {
    // The full-archive export intentionally ignores pagination: walk pages
    // until the cursor is exhausted.
    const all: AdminCaseSummary[] = [];
    const pageSize = 1000;
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listCases({
        limit: pageSize,
        ...(cursor ? { cursor } : {}),
      });
      all.push(...page.cases);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return all;
  }

  async listIncidents(filter?: ListIncidentsFilter): Promise<IncidentListPage> {
    const db = this.db;
    const filters = filter ?? { limit: 100 };

    const filterConditions = [];
    if (filters.search?.trim()) {
      const term = `%${filters.search.trim().toLowerCase()}%`;
      filterConditions.push(sql`lower(${recallCases.publicReference}) like ${term}`);
    }
    if (filters.severity) {
      filterConditions.push(eq(incidents.injurySeverity, filters.severity as never));
    }
    if (filters.reportabilityStatus) {
      filterConditions.push(eq(reportabilityReviews.status, filters.reportabilityStatus as never));
    }
    const filterWhere = filterConditions.length > 0 ? and(...filterConditions) : undefined;

    const cursor = filters.cursor ? parseIncidentCursor(filters.cursor) : null;
    let cursorCondition = null;
    if (filters.cursor && !cursor) {
      cursorCondition = sql`false`;
    } else if (cursor) {
      cursorCondition = or(
        lt(incidents.createdAt, cursor.createdAt),
        and(eq(incidents.createdAt, cursor.createdAt), lt(incidents.id, cursor.id)),
      );
    }
    const pageWhere = cursorCondition
      ? filterWhere
        ? and(filterWhere, cursorCondition)
        : cursorCondition
      : filterWhere;

    const rows = await db
      .select({
        id: incidents.id,
        caseReference: recallCases.publicReference,
        caseStatus: recallCases.status,
        answer: incidents.answer,
        eventTypes: incidents.eventTypes,
        injurySeverity: incidents.injurySeverity,
        medicalTreatment: incidents.medicalTreatment,
        failureMode: incidents.failureMode,
        medicalTreatmentReceived: incidents.medicalTreatmentReceived,
        unitType: incidents.unitType,
        occurredAt: incidents.occurredAt,
        createdAt: incidents.createdAt,
        reviewId: reportabilityReviews.id,
        reviewStatus: reportabilityReviews.status,
        cpscReference: reportabilityReviews.cpscReference,
        filedAt: reportabilityReviews.filedAt,
        decisionAt: reportabilityReviews.decisionAt,
      })
      .from(incidents)
      .innerJoin(recallCases, eq(recallCases.id, incidents.caseId))
      .leftJoin(reportabilityReviews, eq(reportabilityReviews.incidentId, incidents.id))
      .where(pageWhere)
      .orderBy(desc(incidents.createdAt), desc(incidents.id))
      .limit(filters.limit);

    const [totalRow] = await db
      .select({ value: count() })
      .from(incidents)
      .innerJoin(recallCases, eq(recallCases.id, incidents.caseId))
      .leftJoin(reportabilityReviews, eq(reportabilityReviews.incidentId, incidents.id))
      .where(filterWhere);
    const total = Number(totalRow?.value ?? 0);

    let nextCursor: string | null = null;
    if (rows.length === filters.limit && rows.length > 0) {
      const last = rows[rows.length - 1]!;
      const [lookahead] = await db
        .select({ id: incidents.id })
        .from(incidents)
        .where(
          and(
            pageWhere,
            or(
              lt(incidents.createdAt, last.createdAt),
              and(eq(incidents.createdAt, last.createdAt), lt(incidents.id, last.id)),
            ),
          ),
        )
        .limit(1);
      if (lookahead) nextCursor = buildIncidentCursor(last.createdAt, last.id);
    }

    return {
      incidents: rows.map((row) => ({
        id: row.id,
        caseReference: row.caseReference,
        caseStatus: row.caseStatus,
        answer: row.answer,
        eventTypes: row.eventTypes,
        injurySeverity: row.injurySeverity ?? null,
        medicalTreatment: row.medicalTreatment ?? null,
        failureMode: row.failureMode ?? null,
        medicalTreatmentReceived: row.medicalTreatmentReceived ?? null,
        unitType: row.unitType ?? null,
        occurredAt: row.occurredAt ? row.occurredAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        reportability: row.reviewId
          ? {
              id: row.reviewId,
              status: row.reviewStatus ?? 'pending',
              cpscReference: row.cpscReference ?? null,
              filedAt: row.filedAt ? row.filedAt.toISOString() : null,
              decisionAt: row.decisionAt ? row.decisionAt.toISOString() : null,
            }
          : null,
      })),
      total,
      nextCursor,
    };
  }

  async getIncidentDetail(id: string): Promise<IncidentDetailView | null> {
    const db = this.db;
    const rows = await db
      .select({
        id: incidents.id,
        caseReference: recallCases.publicReference,
        caseStatus: recallCases.status,
        answer: incidents.answer,
        eventTypes: incidents.eventTypes,
        injurySeverity: incidents.injurySeverity,
        medicalTreatment: incidents.medicalTreatment,
        failureMode: incidents.failureMode,
        medicalTreatmentReceived: incidents.medicalTreatmentReceived,
        unitType: incidents.unitType,
        occurredAt: incidents.occurredAt,
        createdAt: incidents.createdAt,
        reviewId: reportabilityReviews.id,
        reviewStatus: reportabilityReviews.status,
        cpscReference: reportabilityReviews.cpscReference,
        filedAt: reportabilityReviews.filedAt,
        decisionAt: reportabilityReviews.decisionAt,
      })
      .from(incidents)
      .innerJoin(recallCases, eq(recallCases.id, incidents.caseId))
      .leftJoin(reportabilityReviews, eq(reportabilityReviews.incidentId, incidents.id))
      .where(eq(incidents.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return null;

    const incident: AdminIncidentSummary = {
      id: row.id,
      caseReference: row.caseReference,
      caseStatus: row.caseStatus,
      answer: row.answer,
      eventTypes: row.eventTypes,
      injurySeverity: row.injurySeverity ?? null,
      medicalTreatment: row.medicalTreatment ?? null,
      failureMode: row.failureMode ?? null,
      medicalTreatmentReceived: row.medicalTreatmentReceived ?? null,
      unitType: row.unitType ?? null,
      occurredAt: row.occurredAt ? row.occurredAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      reportability: row.reviewId
        ? {
            id: row.reviewId,
            status: row.reviewStatus ?? 'pending',
            cpscReference: row.cpscReference ?? null,
            filedAt: row.filedAt ? row.filedAt.toISOString() : null,
            decisionAt: row.decisionAt ? row.decisionAt.toISOString() : null,
          }
        : null,
    };

    // Review history. Audit rows hang off the *review* id: both writers (the
    // staff-session close and the legacy admin-key close) record
    // `resourceType: 'review'` / `resourceId: <reviewId>`, and no writer ever
    // emits 'reportability' or 'incident'. Matching on those two — as this
    // query used to — returned nothing on every incident, so a completed
    // safety review rendered with an empty trail.
    //
    // Case-scoped events are included as well: status transitions are what
    // make a review closable, so they belong on the same timeline.
    const reviewId = row.reviewId;
    const reviewEvents = await this.db
      .select({
        id: adminAuditEvents.id,
        action: adminAuditEvents.action,
        actorRole: adminAuditEvents.actorRole,
        outcome: adminAuditEvents.outcome,
        reasonCode: adminAuditEvents.reasonCode,
        occurredAt: adminAuditEvents.occurredAt,
      })
      .from(adminAuditEvents)
      .where(
        or(
          ...(reviewId
            ? [
                and(
                  eq(adminAuditEvents.resourceType, 'review'),
                  eq(adminAuditEvents.resourceId, reviewId),
                ),
              ]
            : []),
          and(
            eq(adminAuditEvents.resourceType, 'case'),
            eq(adminAuditEvents.resourceId, row.caseReference),
          ),
        ),
      )
      .orderBy(desc(adminAuditEvents.occurredAt))
      .limit(50)
      .catch(() => []);

    return {
      incident,
      caseReference: row.caseReference,
      caseStatus: row.caseStatus,
      reviewEvents: reviewEvents.map((event) => ({
        id: event.id,
        action: event.action,
        actorRole: event.actorRole,
        outcome: event.outcome,
        reasonCode: event.reasonCode ?? null,
        occurredAt: event.occurredAt.toISOString(),
      })),
    };
  }

  async listCampaigns(): Promise<AdminCampaignSummary[]> {
    const db = this.db;
    const rows = await db
      .select({
        id: recallCampaigns.id,
        slug: recallCampaigns.slug,
        code: recallCampaigns.code,
        status: recallCampaigns.status,
        launchAt: recallCampaigns.launchAt,
        closeAt: recallCampaigns.closeAt,
        title: campaignLocalizations.title,
      })
      .from(recallCampaigns)
      .leftJoin(campaignVersions, eq(campaignVersions.id, recallCampaigns.publishedVersionId))
      .leftJoin(
        campaignLocalizations,
        and(
          eq(campaignLocalizations.campaignVersionId, campaignVersions.id),
          eq(campaignLocalizations.locale, recallCampaigns.defaultLocale),
        ),
      )
      .orderBy(desc(recallCampaigns.updatedAt))
      .limit(200);

    const counts = await db
      .select({ campaignId: recallCases.campaignId, caseCount: sql<number>`count(*)::int` })
      .from(recallCases)
      .groupBy(recallCases.campaignId);
    const countByCampaign = new Map(counts.map((row) => [row.campaignId, row.caseCount]));

    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      code: row.code,
      status: row.status,
      launchAt: row.launchAt ? row.launchAt.toISOString() : null,
      closeAt: row.closeAt ? row.closeAt.toISOString() : null,
      ...(row.title ? { title: row.title } : {}),
      caseCount: countByCampaign.get(row.id) ?? 0,
    }));
  }

  async closeReportabilityReview(
    reviewId: string,
    input: CloseReportabilityReviewInput,
  ): Promise<void> {
    const db = this.db;

    const [review] = await db
      .select()
      .from(reportabilityReviews)
      .where(eq(reportabilityReviews.id, reviewId))
      .limit(1);
    if (!review) throw new ResourceNotFoundError('Reportability Review was not found.');
    if (review.status !== 'pending') {
      throw new ClaimValidationError('Only a pending Reportability Review can be closed.');
    }

    if (input.outcome === 'filed' && !input.cpscReference) {
      throw new ClaimValidationError('cpscReference is required when closing as filed.');
    }
    if (input.rationale.trim().length < 10) {
      throw new ClaimValidationError('A rationale of at least 10 characters is required.');
    }
    if (
      input.outcome === 'filed' &&
      (!input.filingEvidence || input.filingEvidence.trim().length < 10)
    ) {
      throw new ClaimValidationError(
        'filingEvidence of at least 10 characters is required when closing as filed: what the filing rests on.',
      );
    }
    if (input.outcome !== 'filed' && (input.filedAt || input.filingEvidence)) {
      // A filing date or a filing receipt on a review that decided not to file is a
      // contradiction: one of the two is wrong, and a silent ignore would store the
      // half that was meant while discarding the half that was not.
      throw new ClaimValidationError(
        'A review closed as documented_non_reportable cannot carry filedAt or filingEvidence.',
      );
    }

    const filedAt = input.outcome === 'filed' ? parseFiledAt(input.filedAt) : null;
    const rationale = await this.crypto.encrypt(input.rationale);
    const filingEvidence =
      input.outcome === 'filed' ? await this.crypto.encrypt(input.filingEvidence ?? '') : null;
    await db
      .update(reportabilityReviews)
      .set({
        status: input.outcome,
        reviewerId: input.reviewerId,
        rationaleEncrypted: rationale.value,
        decisionAt: new Date(),
        ...(input.outcome === 'filed'
          ? {
              cpscReference: input.cpscReference,
              filedAt,
              filingEvidenceEncrypted: filingEvidence?.value,
            }
          : {}),
      })
      .where(eq(reportabilityReviews.id, reviewId));
  }

  async getCaseDetail(input: GetCaseDetailInput): Promise<AdminCaseDetail | null> {
    const db = this.db;
    const [caseRow] = await db
      .select()
      .from(recallCases)
      .where(eq(recallCases.publicReference, input.caseReference))
      .limit(1);
    if (!caseRow) return null;

    const [consumerRow] = await db
      .select()
      .from(caseConsumers)
      .where(eq(caseConsumers.caseId, caseRow.id))
      .limit(1);

    // Fail closed: raw PII only on an explicit raw request from a role that
    // holds the raw-PII permission. Every honored raw read is audited by the
    // route as `pii.view_raw`.
    const tier =
      input.piiLevel === 'raw'
        ? input.viewerPermissions !== undefined
          ? input.viewerPermissions.includes('case.detail.read_pii_raw')
            ? 'raw'
            : 'masked'
          : piiTierFor(input.viewerRole)
        : 'masked';
    const consumer = consumerRow
      ? await this.renderConsumer(consumerRow, tier)
      : ({ piiTier: tier } as CaseDetailConsumer);

    const incident = await this.incidentFor(caseRow.id, tier);
    // A16: when a review-required escalation opened a review on a case with no
    // incident record, that review is the case's reportability gate — surface
    // it top-level so the console can offer the same close form incident cases
    // get inside `incident.reportability`.
    const caseReportability = incident ? null : await this.caseReviewFor(caseRow.id);
    const campaign = await this.campaignFor(caseRow.campaignVersionId, caseRow.locale);
    const resolutionPolicy = await readResolutionPolicy(db, caseRow.id);
    const resolution = this.resolutions ? await this.resolutions.getForCase(caseRow.id) : null;
    return {
      caseReference: caseRow.publicReference,
      status: caseRow.status,
      subtype: caseRow.subtype,
      incidentFlag: caseRow.incidentFlag,
      submittedAt: caseRow.submittedAt.toISOString(),
      assignedToStaffUserId: caseRow.assignedToStaffUserId,
      assignedAt: caseRow.assignedAt ? caseRow.assignedAt.toISOString() : null,
      ...(campaign ? { campaign } : {}),
      products: await this.productsFor(caseRow.id, tier),
      documents: await this.documentsFor(caseRow.id),
      incident,
      ...(caseReportability ? { reportability: caseReportability } : {}),
      consumer,
      resolutionPolicy,
      resolution,
      workflow: await this.workflowFor(
        caseRow,
        incident?.reportability?.status ?? caseReportability?.status ?? null,
        resolutionPolicy,
        this.resolutions ? resolution : undefined,
      ),
      disposalTaskId: await db
        .select({ id: disposalTasks.id })
        .from(disposalTasks)
        .where(eq(disposalTasks.caseId, caseRow.id))
        .limit(1)
        .then((r) => r[0]?.id ?? null),
      events: (
        await db
          .select()
          .from(caseEvents)
          .where(eq(caseEvents.caseId, caseRow.id))
          .orderBy(desc(caseEvents.occurredAt))
          .limit(100)
      )
        .reverse()
        .map((event) => ({
          id: event.id,
          eventType: event.eventType,
          actorType: event.actorType,
          actorId: event.actorId,
          data: event.data,
          occurredAt: event.occurredAt.toISOString(),
        })),
    };
  }

  /** The campaign context a case was submitted against (title via case locale). */
  private async campaignFor(campaignVersionId: string, locale: string) {
    const [row] = await this.db
      .select({
        slug: recallCampaigns.slug,
        code: recallCampaigns.code,
        title: campaignLocalizations.title,
      })
      .from(campaignVersions)
      .innerJoin(recallCampaigns, eq(recallCampaigns.id, campaignVersions.campaignId))
      .leftJoin(
        campaignLocalizations,
        and(
          eq(campaignLocalizations.campaignVersionId, campaignVersions.id),
          eq(campaignLocalizations.locale, locale),
        ),
      )
      .where(eq(campaignVersions.id, campaignVersionId))
      .limit(1);
    if (!row) return undefined;
    return { slug: row.slug, code: row.code, ...(row.title ? { title: row.title } : {}) };
  }

  private async productsFor(caseId: string, tier: 'masked' | 'raw'): Promise<AdminCaseProduct[]> {
    const rows = await this.db
      .select({
        id: claimedProducts.id,
        quantity: claimedProducts.quantity,
        shape: claimedProducts.shape,
        flavor: claimedProducts.flavor,
        lotCode: claimedProducts.lotCode,
        dateCode: claimedProducts.dateCode,
        purchaseChannel: claimedProducts.purchaseChannel,
        purchaseDate: claimedProducts.purchaseDate,
        orderNumberEncrypted: claimedProducts.orderNumberEncrypted,
        checkResult: claimedProducts.checkResult,
        identificationMode: claimedProducts.identificationMode,
        reasonCodes: claimedProducts.reasonCodes,
        purchaseCorroboration: claimedProducts.purchaseCorroboration,
        riskFlags: claimedProducts.riskFlags,
      })
      .from(claimedProducts)
      .where(eq(claimedProducts.caseId, caseId))
      .orderBy(asc(claimedProducts.createdAt));
    return await Promise.all(
      rows.map(async (row) => {
        // The order-number column stores only the ciphertext (no key_version
        // column); the envelope embeds `v1`, so decrypt with the fixed version
        // and degrade gracefully if the value is malformed/legacy.
        let orderNumber: string | null | undefined;
        if (row.orderNumberEncrypted) {
          try {
            const plaintext = await this.crypto.decrypt({
              value: row.orderNumberEncrypted,
              keyVersion: 'v1',
            });
            orderNumber = tier === 'raw' ? plaintext : maskOrderNumber(plaintext);
          } catch {
            orderNumber = null;
          }
        }
        return {
          id: row.id,
          quantity: row.quantity,
          shape: row.shape,
          flavor: row.flavor,
          lotCode: row.lotCode,
          dateCode: row.dateCode,
          purchaseChannel: row.purchaseChannel,
          purchaseDate: row.purchaseDate ?? null,
          ...(orderNumber !== undefined ? { orderNumber } : {}),
          checkResult: row.checkResult,
          identificationMode: row.identificationMode ?? null,
          reasonCodes: row.reasonCodes ?? null,
          purchaseCorroboration: row.purchaseCorroboration ?? null,
          riskFlags: row.riskFlags ?? null,
        };
      }),
    );
  }

  /** Evidence metadata for the case — never storage pathnames, never blobs. */
  private async documentsFor(caseId: string) {
    const rows = await this.db
      .select({
        id: documentUploads.id,
        category: documentUploads.category,
        categorySlot: documentUploads.categorySlot,
        originalFileName: documentUploads.originalFileName,
        declaredMimeType: documentUploads.declaredMimeType,
        sizeBytes: documentUploads.sizeBytes,
        uploadStatus: documentUploads.uploadStatus,
        scanStatus: documentUploads.scanStatus,
        uploadedAt: documentUploads.uploadedAt,
      })
      .from(documentUploads)
      .where(eq(documentUploads.caseId, caseId))
      .orderBy(asc(documentUploads.createdAt));
    return rows.map((row) => ({
      ...row,
      categorySlot: row.categorySlot ?? null,
      uploadedAt: row.uploadedAt ? row.uploadedAt.toISOString() : null,
    }));
  }

  /**
   * The incident joined to its reportability gate. The narrative is decrypted
   * only for the raw PII tier — masked viewers never receive it, and the raw
   * read is audited by the route as a `pii.view_raw` event.
   */
  private async incidentFor(caseId: string, tier: 'masked' | 'raw') {
    const [row] = await this.db
      .select({
        id: incidents.id,
        answer: incidents.answer,
        eventTypes: incidents.eventTypes,
        narrativeKeyVersion: incidents.narrativeKeyVersion,
        narrativeEncrypted: incidents.narrativeEncrypted,
        injurySeverity: incidents.injurySeverity,
        medicalTreatment: incidents.medicalTreatment,
        usedAsIntended: incidents.usedAsIntended,
        failureMode: incidents.failureMode,
        medicalTreatmentReceived: incidents.medicalTreatmentReceived,
        unitType: incidents.unitType,
        injuryDescriptionKeyVersion: incidents.injuryDescriptionKeyVersion,
        injuryDescriptionEncrypted: incidents.injuryDescriptionEncrypted,
        failureModeOtherDescriptionKeyVersion: incidents.failureModeOtherDescriptionKeyVersion,
        failureModeOtherDescriptionEncrypted: incidents.failureModeOtherDescriptionEncrypted,
        occurredAt: incidents.occurredAt,
        occurredDateUnknown: incidents.occurredDateUnknown,
        companyObtainedAt: incidents.companyObtainedAt,
        reviewId: reportabilityReviews.id,
        reviewStatus: reportabilityReviews.status,
        cpscReference: reportabilityReviews.cpscReference,
        filedAt: reportabilityReviews.filedAt,
      })
      .from(incidents)
      .leftJoin(reportabilityReviews, eq(reportabilityReviews.incidentId, incidents.id))
      .where(eq(incidents.caseId, caseId))
      .limit(1);
    if (!row) return null;

    // The same key-mismatch hazard as consumer PII: raw-tier detail that cannot
    // be decrypted degrades to an explicit flag instead of failing the case
    // view, and is never silently indistinguishable from an incident that has
    // no narrative at all.
    let narrative: string | undefined;
    let injuryDescription: string | undefined;
    let failureModeOtherDescription: string | undefined;
    let piiUnreadable = false;
    if (tier === 'raw') {
      try {
        narrative = await this.crypto.decrypt({
          value: row.narrativeEncrypted,
          keyVersion: row.narrativeKeyVersion,
        });
      } catch {
        piiUnreadable = true;
      }

      // The injury description is testimonial detail about a person, so it
      // follows the narrative's tier rule exactly: decrypted for the raw tier,
      // never sent to a masked viewer, covered by the same audited raw read.
      if (row.injuryDescriptionEncrypted && row.injuryDescriptionKeyVersion) {
        try {
          injuryDescription = await this.crypto.decrypt({
            value: row.injuryDescriptionEncrypted,
            keyVersion: row.injuryDescriptionKeyVersion,
          });
        } catch {
          piiUnreadable = true;
        }
      }

      // What `other` means is the same kind of testimonial free text, so it
      // rides along with the injury description's tier and failure handling.
      if (row.failureModeOtherDescriptionEncrypted && row.failureModeOtherDescriptionKeyVersion) {
        try {
          failureModeOtherDescription = await this.crypto.decrypt({
            value: row.failureModeOtherDescriptionEncrypted,
            keyVersion: row.failureModeOtherDescriptionKeyVersion,
          });
        } catch {
          piiUnreadable = true;
        }
      }

      if (piiUnreadable) {
        consoleSafeLogger.error('Stored incident narrative could not be decrypted', {
          caseId,
          errorCode: 'pii_decrypt_failed',
        });
      }
    }

    return {
      id: row.id,
      answer: row.answer,
      eventTypes: row.eventTypes,
      injurySeverity: row.injurySeverity ?? null,
      medicalTreatment: row.medicalTreatment ?? null,
      usedAsIntended: row.usedAsIntended ?? null,
      failureMode: row.failureMode ?? null,
      medicalTreatmentReceived: row.medicalTreatmentReceived ?? null,
      unitType: row.unitType ?? null,
      occurredAt: row.occurredAt ? row.occurredAt.toISOString() : null,
      occurredDateUnknown: row.occurredDateUnknown,
      companyObtainedAt: row.companyObtainedAt.toISOString(),
      reportability: row.reviewId
        ? {
            id: row.reviewId,
            status: row.reviewStatus ?? 'pending',
            cpscReference: row.cpscReference ?? null,
            filedAt: row.filedAt ? row.filedAt.toISOString() : null,
          }
        : null,
      ...(narrative !== undefined ? { narrative } : {}),
      ...(injuryDescription !== undefined ? { injuryDescription } : {}),
      ...(failureModeOtherDescription !== undefined ? { failureModeOtherDescription } : {}),
      ...(piiUnreadable ? { piiUnavailable: true } : {}),
    };
  }

  /**
   * The case-level reportability review for a case with no incident record —
   * opened automatically when a review-required escalation is recorded (A16).
   * Returns the same shape as `incident.reportability` so the console can treat
   * the two exactly alike.
   */
  private async caseReviewFor(caseId: string) {
    const [row] = await this.db
      .select({
        id: reportabilityReviews.id,
        status: reportabilityReviews.status,
        cpscReference: reportabilityReviews.cpscReference,
        filedAt: reportabilityReviews.filedAt,
      })
      .from(reportabilityReviews)
      .where(eq(reportabilityReviews.caseId, caseId))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      cpscReference: row.cpscReference ?? null,
      filedAt: row.filedAt ? row.filedAt.toISOString() : null,
    };
  }

  /**
   * `reportabilityStatus` may be passed in by callers that already loaded the
   * incident (getCaseDetail); when omitted it is queried (listCases path).
   */ private async workflowFor(
    caseRow: {
      id: string;
      status: CaseStatus;
      subtype: 'standard' | 'injury_hazard';
      incidentFlag: boolean;
    },
    reportabilityStatus?: string | null,
    policy?: ResolutionPolicy,
    loadedResolution?: {
      requestedType: 'replacement' | 'refund' | null;
      approvedType: 'replacement' | 'refund' | null;
      status: 'requested' | 'approved' | 'externally_completed' | 'cancelled' | null;
      workflowVersion?: string | null;
    } | null,
  ) {
    let reviewStatus = reportabilityStatus;
    if (reviewStatus === undefined) {
      // Case-scoped on purpose: this also picks up the case-level review a
      // review-required escalation opened on a case with no incident record,
      // so the list view and the detail view agree on the review's state.
      const [reviewRow] = await this.db
        .select({ reportabilityStatus: reportabilityReviews.status })
        .from(reportabilityReviews)
        .where(eq(reportabilityReviews.caseId, caseRow.id))
        .limit(1);
      reviewStatus = reviewRow?.reportabilityStatus ?? null;
    }
    const [resolutionRow] =
      loadedResolution !== undefined
        ? [loadedResolution]
        : await this.db
            .select({
              workflowVersion: caseResolutions.workflowVersion,
              requestedType: caseResolutions.requestedType,
              approvedType: caseResolutions.approvedType,
              status: caseResolutions.status,
            })
            .from(caseResolutions)
            .where(eq(caseResolutions.caseId, caseRow.id))
            .limit(1);
    return evaluate({
      resolutionPolicy: policy ?? (await readResolutionPolicy(this.db, caseRow.id)),
      caseStatus: caseRow.status,
      subtype: caseRow.subtype,
      incidentFlag: caseRow.incidentFlag,
      reportabilityStatus:
        (reviewStatus as 'pending' | 'filed' | 'documented_non_reportable' | null) ?? null,
      resolution: resolutionRow ?? null,
    });
  }

  private async renderConsumer(
    row: typeof caseConsumers.$inferSelect,
    tier: 'masked' | 'raw',
  ): Promise<CaseDetailConsumer> {
    // One key covers every field of the row, so an authentication failure is
    // never partial — the whole record is unreadable. That happens when a key
    // is rotated without a backfill, or when another environment writing to the
    // same database holds a different key. It must degrade to an explicit
    // "unreadable" answer: failing the request would take down the whole case
    // view over one row, and rendering blanks would read as "the consumer left
    // this empty". The ciphertext is never echoed back.
    let unreadable = false;
    const read = async (value: string | null): Promise<string | undefined> => {
      if (!value) return undefined;
      try {
        return await this.crypto.decrypt({ value, keyVersion: row.keyVersion });
      } catch {
        unreadable = true;
        return undefined;
      }
    };
    const firstName = await read(row.firstNameEncrypted);
    const lastName = await read(row.lastNameEncrypted);
    const email = await read(row.emailEncrypted);
    const phone = await read(row.phoneEncrypted);
    const address = await read(row.addressEncrypted);

    if (unreadable) {
      consoleSafeLogger.error('Stored case consumer PII could not be decrypted', {
        caseId: row.caseId,
        errorCode: 'pii_decrypt_failed',
      });
      return { piiTier: tier, piiUnavailable: true };
    }

    let parsedAddress: Record<string, unknown> | undefined;
    if (address) {
      try {
        parsedAddress = JSON.parse(address) as Record<string, unknown>;
      } catch {
        parsedAddress = { raw: address };
      }
    }

    if (tier === 'raw') {
      return {
        piiTier: 'raw',
        firstName,
        lastName,
        email,
        phone,
        countryCode: row.countryCode,
        address: parsedAddress,
      };
    }
    return {
      piiTier: 'masked',
      firstName: firstName ? maskName(firstName) : undefined,
      lastName: lastName ? maskName(lastName) : undefined,
      email: email ? maskEmail(email) : undefined,
      phone: phone ? maskPhone(phone) : undefined,
      countryCode: row.countryCode,
      address: maskAddress(parsedAddress) as unknown as Record<string, unknown>,
    };
  }

  async listCaseEscalations(caseReference: string): Promise<CaseEscalationRow[]> {
    const caseId = await this.caseIdForReference(caseReference);
    const rows = await this.db
      .select({
        id: caseEscalations.id,
        category: caseEscalations.category,
        reason: caseEscalations.reason,
        openedAt: caseEscalations.openedAt,
        openedByStaffUserId: caseEscalations.openedByStaffUserId,
        closedAt: caseEscalations.closedAt,
        closedByStaffUserId: caseEscalations.closedByStaffUserId,
        closureEvidence: caseEscalations.closureEvidence,
        reviewId: caseEscalations.reviewId,
      })
      .from(caseEscalations)
      .where(eq(caseEscalations.caseId, caseId))
      // Open first, then most recent: the ones that block a closure are the ones a
      // reader needs to see.
      .orderBy(asc(caseEscalations.closedAt), desc(caseEscalations.openedAt));
    return rows.map((row) => ({
      id: row.id,
      category: row.category,
      reason: row.reason,
      openedAt: row.openedAt.toISOString(),
      openedByStaffUserId: row.openedByStaffUserId ?? null,
      closedAt: row.closedAt ? row.closedAt.toISOString() : null,
      closedByStaffUserId: row.closedByStaffUserId ?? null,
      closureEvidence: row.closureEvidence ?? null,
      reviewId: row.reviewId ?? null,
    }));
  }

  async openCaseEscalation(input: OpenCaseEscalationInput): Promise<{ escalationId: string }> {
    const reason = input.reason.trim();
    if (reason.length < 10) {
      throw new ClaimValidationError('An escalation reason of at least 10 characters is required.');
    }
    const caseId = await this.caseIdForReference(input.caseReference);
    let reviewId = input.reviewId ?? null;
    if (
      !reviewId &&
      (REVIEW_REQUIRED_ESCALATION_CATEGORIES as readonly string[]).includes(input.category)
    ) {
      // A16: the report-gated categories owe a reportability review even when
      // the case has no incident record, so opening one makes the review exist —
      // the escalation record says why the case left the standard path, and the
      // review is the safety sign-off that must be decided before closure.
      const [existing] = await this.db
        .select({ id: reportabilityReviews.id })
        .from(reportabilityReviews)
        .where(eq(reportabilityReviews.caseId, caseId))
        .limit(1);
      if (existing) {
        reviewId = existing.id;
      } else {
        // An incident case whose review is missing (legacy data) re-attaches to
        // its incident; a case without one gets the case-level form. The unique
        // index on case_id makes two concurrent opens agree on one row: the
        // loser of the insert race re-reads what the winner created.
        const [incidentRow] = await this.db
          .select({ id: incidents.id })
          .from(incidents)
          .where(eq(incidents.caseId, caseId))
          .limit(1);
        const inserted = await this.db
          .insert(reportabilityReviews)
          .values({
            caseId,
            ...(incidentRow ? { incidentId: incidentRow.id } : {}),
            status: 'pending',
          })
          .onConflictDoNothing({ target: reportabilityReviews.caseId })
          .returning({ id: reportabilityReviews.id });
        if (inserted[0]) {
          reviewId = inserted[0].id;
        } else {
          const [raced] = await this.db
            .select({ id: reportabilityReviews.id })
            .from(reportabilityReviews)
            .where(eq(reportabilityReviews.caseId, caseId))
            .limit(1);
          reviewId = raced?.id ?? null;
        }
      }
    }
    const [row] = await this.db
      .insert(caseEscalations)
      .values({
        caseId,
        category: input.category,
        reason,
        ...(reviewId ? { reviewId } : {}),
        openedByStaffUserId: input.actorStaffUserId,
      })
      .returning({ id: caseEscalations.id });
    return { escalationId: row!.id };
  }

  async closeCaseEscalation(input: CloseCaseEscalationInput): Promise<void> {
    const evidence = input.closureEvidence.trim();
    if (evidence.length < 10) {
      throw new ClaimValidationError(
        'What closed this escalation must be recorded in at least 10 characters.',
      );
    }
    // The predicate carries the "still open" condition rather than reading first and
    // writing after: two closers racing would otherwise both succeed, the second
    // overwriting who closed it and on what.
    const closed = await this.db
      .update(caseEscalations)
      .set({
        closedAt: new Date(),
        closedByStaffUserId: input.actorStaffUserId,
        closureEvidence: evidence,
        updatedAt: new Date(),
      })
      .where(and(eq(caseEscalations.id, input.escalationId), isNull(caseEscalations.closedAt)))
      .returning({ id: caseEscalations.id });
    if (closed.length === 0) {
      throw new ClaimValidationError('This escalation is not open, or does not exist.');
    }
  }

  async approveResolution(
    caseReference: string,
    input: Omit<ApproveResolutionInput, 'caseId'>,
  ): Promise<CaseResolution> {
    if (!this.resolutions) throw new NotImplementedServiceError('Resolution service');
    const caseId = await this.caseIdForReference(caseReference);
    // ResolutionService.approve already enqueues the approval email (03A/03B)
    // inside its own transaction, deduped per case + resolution type — no
    // duplicate send here.
    return this.resolutions.approve({
      ...input,
      caseId,
    });
  }

  async completeResolution(
    caseReference: string,
    input: Omit<CompleteResolutionInput, 'caseId'>,
  ): Promise<CaseResolution> {
    if (!this.resolutions) throw new NotImplementedServiceError('Resolution service');
    return this.resolutions.recordExternalCompletion({
      ...input,
      caseId: await this.caseIdForReference(caseReference),
    });
  }

  async recordShipment(
    caseReference: string,
    input: Omit<RecordShipmentInput, 'caseId'>,
  ): Promise<CaseResolution> {
    if (!this.resolutions) throw new NotImplementedServiceError('Resolution service');
    // ResolutionService.recordShipment enqueues the shipment email (06) inside
    // its own transaction, deduped per case + tracking number.
    return this.resolutions.recordShipment({
      ...input,
      caseId: await this.caseIdForReference(caseReference),
    });
  }

  async cancelResolution(
    caseReference: string,
    input: Omit<CancelResolutionInput, 'caseId'>,
  ): Promise<CaseResolution> {
    if (!this.resolutions) throw new NotImplementedServiceError('Resolution service');
    return this.resolutions.cancel({
      ...input,
      caseId: await this.caseIdForReference(caseReference),
    });
  }

  async getDocumentAccess(
    caseReference: string,
    documentId: string,
  ): Promise<AdminDocumentAccess | null> {
    if (!this.blob) throw new NotImplementedServiceError('Blob service');
    const db = this.db;
    const [caseRow] = await db
      .select({ id: recallCases.id })
      .from(recallCases)
      .where(eq(recallCases.publicReference, caseReference))
      .limit(1);
    if (!caseRow) return null;

    const [doc] = await db
      .select({
        id: documentUploads.id,
        caseId: documentUploads.caseId,
        storagePathname: documentUploads.storagePathname,
        originalFileName: documentUploads.originalFileName,
      })
      .from(documentUploads)
      .where(eq(documentUploads.id, documentId))
      .limit(1);
    // The document must exist AND belong to this case — never hand out access
    // to a file the viewer cannot already see in the case detail.
    if (!doc || doc.caseId !== caseRow.id) return null;

    const access = await this.blob.createAccessUrl(doc.storagePathname);
    return {
      documentId: doc.id,
      fileName: doc.originalFileName,
      contentType: access.contentType,
      url: access.url,
      downloadUrl: access.downloadUrl,
    };
  }

  private async caseIdForReference(caseReference: string): Promise<string> {
    const [row] = await this.db
      .select({ id: recallCases.id })
      .from(recallCases)
      .where(eq(recallCases.publicReference, caseReference))
      .limit(1);
    if (!row) throw new ResourceNotFoundError('Case was not found.');
    return row.id;
  }

  async assignCase(caseReference: string, staffUserId: string | null): Promise<void> {
    const db = this.db;
    const result = await db
      .update(recallCases)
      .set({ assignedToStaffUserId: staffUserId, assignedAt: staffUserId ? new Date() : null })
      .where(eq(recallCases.publicReference, caseReference))
      .returning({ id: recallCases.id });
    if (result.length === 0) throw new ResourceNotFoundError('Case was not found.');
  }

  async transitionCaseStatus(
    caseReference: string,
    nextStatus: string,
    actorUserId: string,
    note?: string,
    bypassWorkflow = false,
  ): Promise<void> {
    const db = this.db;
    // Lock the case row: two concurrent transitions would otherwise both read
    // the same pre-transition status, both record an event, and both enqueue
    // the same consumer email.
    const [caseRow] = await db
      .select({
        id: recallCases.id,
        publicReference: recallCases.publicReference,
        locale: recallCases.locale,
        status: recallCases.status,
        subtype: recallCases.subtype,
        incidentFlag: recallCases.incidentFlag,
      })
      .from(recallCases)
      .where(eq(recallCases.publicReference, caseReference))
      .for('update')
      .limit(1);
    if (!caseRow) throw new ResourceNotFoundError('Case was not found.');

    const trimmedNote = note?.trim();
    if (trimmedNote && trimmedNote.length > 2000) {
      throw new ClaimValidationError('The transition note must be at most 2000 characters.');
    }

    const [incident] = await db
      .select({ id: incidents.id })
      .from(incidents)
      .where(eq(incidents.caseId, caseRow.id))
      .limit(1);
    const [incidentReview] = incident
      ? await db
          .select({ reportabilityStatus: reportabilityReviews.status })
          .from(reportabilityReviews)
          .where(eq(reportabilityReviews.incidentId, incident.id))
          .limit(1)
      : [];

    const [resolutionRow] = await db
      .select({
        workflowVersion: caseResolutions.workflowVersion,
        requestedType: caseResolutions.requestedType,
        approvedType: caseResolutions.approvedType,
        status: caseResolutions.status,
      })
      .from(caseResolutions)
      .where(eq(caseResolutions.caseId, caseRow.id))
      .limit(1);

    // The note is the consumer-visible reason in the action-required,
    // not-approved, and closure emails, so reason-bearing transitions
    // require one no matter who drives them: bypassing the workflow matrix
    // is an internal convenience that never waives the consumer notice. A
    // closure after an externally completed remedy is the one exception —
    // the case_completed email speaks for itself.
    if (
      transitionRequiresReason(nextStatus, resolutionRow?.status ?? null) &&
      (!trimmedNote || trimmedNote.length < 10)
    ) {
      throw new ClaimValidationError(transitionReasonRequiredMessage(nextStatus));
    }

    // Reportability gate — deliberately OUTSIDE the bypassWorkflow branch below.
    // A safety review is a regulatory control, not a workflow convenience, so no
    // role may close a case while its review is open *or missing*. This is the
    // only reason `force` cannot move a case to `closed`; every other transition
    // stays bypassable.
    //
    // Scope notes:
    //  - `incident` and `incidentReview` were already loaded above, so the
    //    incident half of the gate adds no query.
    //  - Only `closed` is gated. A consumer-driven `withdrawn` must stay
    //    available (the review row simply remains pending against a closed-lite
    //    case, which is visible in the compliance queue).
    //  - A case with no incident and no review-required escalation owes no
    //    review, so standard cases close freely.
    // Escalation gate — outside the bypass for the same reason as the gate above.
    // An open escalation means the case is with legal, a regulator or the media;
    // closing it would take it back out of that conversation, and no role may do that
    // by force any more than it may close over an open safety review.
    let reviewRequired = Boolean(incident);
    if (nextStatus === 'closed') {
      const escalationRows = await db
        .select({ category: caseEscalations.category, closedAt: caseEscalations.closedAt })
        .from(caseEscalations)
        .where(eq(caseEscalations.caseId, caseRow.id))
        .limit(20);
      if (escalationRows.some((row) => row.closedAt === null)) {
        throw new ClaimValidationError(
          'This case cannot be closed while it has an open escalation. Close the escalation first, recording what closed it.',
        );
      }
      // A16: the five report-gated categories owe a completed review even when
      // the case has no incident record. Closing the escalation is not the
      // safety sign-off — the review it opened stays owed until someone decides
      // it, so a closed escalation keeps this half of the gate alive.
      reviewRequired ||= escalationRows.some((row) =>
        (REVIEW_REQUIRED_ESCALATION_CATEGORIES as readonly string[]).includes(row.category),
      );
    }

    if (nextStatus === 'closed' && reviewRequired) {
      if (incident) {
        if (!incidentReview) {
          throw new ClaimValidationError(
            'This case cannot be closed because its safety reportability review is missing. Create and complete the review first.',
          );
        }
        if (incidentReview.reportabilityStatus === 'pending') {
          throw new ClaimValidationError(
            'This case cannot be closed while its safety reportability review is pending. Complete the review first.',
          );
        }
      } else {
        // The case-level review a review-required escalation opened (or should
        // have opened) — same rule, keyed on the case instead of the incident.
        const [caseReview] = await db
          .select({ status: reportabilityReviews.status })
          .from(reportabilityReviews)
          .where(eq(reportabilityReviews.caseId, caseRow.id))
          .limit(1);
        if (!caseReview) {
          throw new ClaimValidationError(
            'This case cannot be closed because its safety reportability review is missing. Create and complete the review first.',
          );
        }
        if (caseReview.status === 'pending') {
          throw new ClaimValidationError(
            'This case cannot be closed while its safety reportability review is pending. Complete the review first.',
          );
        }
      }
    }

    if (bypassWorkflow) {
      await db
        .update(recallCases)
        .set({ status: nextStatus as never })
        .where(eq(recallCases.id, caseRow.id));
      const [event] = await db
        .insert(caseEvents)
        .values({
          caseId: caseRow.id,
          eventType: 'case.status.transitioned',
          actorType: 'staff',
          actorId: actorUserId,
          data: {
            previousStatus: caseRow.status,
            nextStatus,
            forced: true,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          },
        })
        .returning({ id: caseEvents.id });
      // The reason gate above already guarantees a note for reason-bearing
      // statuses; resolveCaseStatusEmail returning null remains the backstop
      // that never sends a reason-less decision email.
      await this.dispatchStatusEmail({
        nextStatus,
        caseId: caseRow.id,
        caseReference: caseRow.publicReference,
        locale: caseRow.locale,
        eventId: event!.id,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        workflowVersion: resolutionRow?.workflowVersion ?? null,
        resolutionStatus: resolutionRow?.status ?? null,
        approvedType: resolutionRow?.approvedType ?? null,
      });
      return;
    }

    const workflow = evaluate({
      caseStatus: caseRow.status,
      subtype: caseRow.subtype,
      incidentFlag: caseRow.incidentFlag,
      reportabilityStatus: incidentReview?.reportabilityStatus ?? null,
      resolution: resolutionRow
        ? {
            requestedType: resolutionRow.requestedType,
            approvedType: resolutionRow.approvedType,
            status: resolutionRow.status,
          }
        : null,
    });
    if (!workflow.allowedActions.includes(`transition:${nextStatus}`)) {
      throw new ClaimValidationError(
        `Status transition from '${caseRow.status}' to '${nextStatus}' is not allowed.`,
      );
    }

    await db
      .update(recallCases)
      .set({ status: nextStatus as never })
      .where(eq(recallCases.id, caseRow.id));
    const [event] = await db
      .insert(caseEvents)
      .values({
        caseId: caseRow.id,
        eventType: 'case.status.transitioned',
        actorType: 'staff',
        actorId: actorUserId,
        data: {
          previousStatus: caseRow.status,
          nextStatus,
          ...(trimmedNote ? { note: trimmedNote } : {}),
        },
      })
      .returning({ id: caseEvents.id });
    // 02 / 04 / 07 / 08 — the status transition owns the consumer email; the
    // event id keeps each occurrence a distinct, idempotent message key.
    await this.dispatchStatusEmail({
      nextStatus,
      caseId: caseRow.id,
      caseReference: caseRow.publicReference,
      locale: caseRow.locale,
      eventId: event!.id,
      ...(trimmedNote ? { note: trimmedNote } : {}),
      workflowVersion: resolutionRow?.workflowVersion ?? null,
      resolutionStatus: resolutionRow?.status ?? null,
      approvedType: resolutionRow?.approvedType ?? null,
    });
  }

  /**
   * Enqueues the consumer email owned by a status transition, if any. Writes
   * through `this.db` so the Communication + Outbox rows commit (or roll
   * back) with the transition; a missing template version fails closed and
   * aborts the transition, exactly like claim submission.
   */
  private async dispatchStatusEmail(params: {
    nextStatus: string;
    caseId: string;
    caseReference: string;
    locale: string;
    eventId: string;
    note?: string;
    workflowVersion?: string | null;
    resolutionStatus: 'requested' | 'approved' | 'externally_completed' | 'cancelled' | null;
    approvedType: 'replacement' | 'refund' | null;
  }): Promise<void> {
    if (!this.emailTrigger) return;
    const email = resolveCaseStatusEmail(params.nextStatus, {
      locale: params.locale,
      caseId: params.caseId,
      caseReference: params.caseReference,
      eventId: params.eventId,
      ...(params.note ? { note: params.note } : {}),
      workflowVersion: params.workflowVersion ?? null,
      resolutionStatus: params.resolutionStatus,
      approvedType: params.approvedType,
      consumerWebBaseUrl: this.consumerWebBaseUrl,
    });
    if (!email) return;
    await this.emailTrigger.trigger(this.db, {
      caseId: params.caseId,
      templateKey: email.templateKey,
      locale: params.locale,
      variables: email.variables,
      deduplicationKey: email.deduplicationKey,
      eventType: email.eventType,
    });
  }
}
