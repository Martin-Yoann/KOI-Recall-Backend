import { renderReplacementEmail } from '../modules/replacement-fulfillment/notifications.js';
import { and, eq, inArray, lte, sql, or } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import {
  campaignMessageTemplates,
  caseResolutions,
  communications,
  outboxEvents,
  templateVersions,
} from '../db/schema/index.js';
import type { SensitiveDataCryptoPort } from '../platform/crypto/port.js';
import type { TransactionalEmailPort } from '../platform/email/port.js';
import { EmailRenderer } from '../platform/email/renderer.js';
import type { OutboxJobResult, OutboxWorker } from './outbox.js';

/** Payload shape written by every email-requesting trigger. */
interface EmailOutboxPayload {
  communicationId?: string;
  variables?: Record<string, string>;
}

const MAX_ATTEMPTS = 5;
const BATCH_LIMIT = 50;

/**
 * Drains the transactional outbox (T5.1/O5): claims a batch of pending events
 * with FOR UPDATE SKIP LOCKED so concurrent workers never double-send, renders
 * the email from the communication + message template, sends via the injected
 * email port, and transitions outbox + communication states. The
 * `deduplicationKey` unique index keeps redeliveries idempotent; failures are
 * retried with backoff up to {@link MAX_ATTEMPTS} then dead-lettered.
 */
export class DrizzleOutboxWorker implements OutboxWorker {
  constructor(
    private readonly db: Database,
    private readonly email: TransactionalEmailPort,
    private readonly crypto: SensitiveDataCryptoPort,
  ) {}

  async runBatch(limit: number = BATCH_LIMIT): Promise<OutboxJobResult> {
    // Claim: atomically select a batch of pending, due events and mark them
    // processing. SKIP LOCKED lets concurrent workers drain disjoint batches.
    const claimedIds = await this.db.transaction(async (tx) => {
      const events = await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          or(
            and(eq(outboxEvents.status, 'pending'), lte(outboxEvents.availableAt, new Date())),
            and(
              eq(outboxEvents.status, 'processing'),
              lte(outboxEvents.lockedAt, new Date(Date.now() - 120000)),
            ),
          ),
        )
        .limit(limit)
        .for('update', { skipLocked: true });

      if (events.length === 0) return [];

      const ids = events.map((event) => event.id);
      await tx
        .update(outboxEvents)
        .set({
          status: 'processing',
          lockedAt: new Date(),
          attempts: sql`${outboxEvents.attempts} + 1`,
        })
        .where(inArray(outboxEvents.id, ids));

      return ids;
    });

    if (claimedIds.length === 0) return { claimed: 0, succeeded: 0, failed: 0 };

    let succeeded = 0;
    let failed = 0;
    for (const id of claimedIds) {
      try {
        const outcome = await this.processEvent(id);
        if (outcome === 'succeeded') succeeded += 1;
        else failed += 1;
      } catch (error) {
        const [event] = await this.db
          .select({ attempts: outboxEvents.attempts })
          .from(outboxEvents)
          .where(eq(outboxEvents.id, id))
          .limit(1);
        if (event) await this.fail(id, event.attempts, errorCode(error));
        failed += 1;
      }
    }
    return { claimed: claimedIds.length, succeeded, failed };
  }

  private async processEvent(id: string): Promise<'succeeded' | 'failed'> {
    const db = this.db;

    const [event] = await db.select().from(outboxEvents).where(eq(outboxEvents.id, id)).limit(1);
    if (!event || event.status !== 'processing') return 'failed';

    const payload = event.payload as EmailOutboxPayload;
    if (!payload.communicationId) {
      await this.fail(id, event.attempts, 'communication_id_missing');
      return 'failed';
    }

    const [communication] = await db
      .select()
      .from(communications)
      .where(eq(communications.id, payload.communicationId))
      .limit(1);
    if (!communication) {
      await this.fail(id, event.attempts, 'communication_not_found');
      return 'failed';
    }

    // Versioned path: render at send time from template_versions. Legacy rows
    // queued before template versioning carry only a campaignMessageTemplates
    // id and no variables — send their stored subject/body verbatim so
    // in-flight events keep draining instead of dead-lettering.
    let subject: string;
    let html: string;
    let text: string;
    if (communication.templateVersionId) {
      const [template] = await db
        .select()
        .from(templateVersions)
        .where(eq(templateVersions.id, communication.templateVersionId))
        .limit(1);
      if (!template) {
        await this.fail(id, event.attempts, 'template_version_not_found');
        return 'failed';
      }

      const variables = payload.variables ?? {};
      subject = EmailRenderer.render(template.subject, variables);
      const replacement =
        template.templateKey.startsWith('replacement_') && template.templateKey.endsWith('_v1');
      html = replacement
        ? renderReplacementEmail(template.htmlBody, variables, true)
        : EmailRenderer.render(template.htmlBody, variables);
      text = replacement
        ? renderReplacementEmail(template.textBody, variables, false)
        : EmailRenderer.render(template.textBody, variables);
    } else {
      if (!communication.templateId) {
        await this.fail(id, event.attempts, 'template_missing');
        return 'failed';
      }
      const [template] = await db
        .select({
          subject: campaignMessageTemplates.subject,
          htmlBody: campaignMessageTemplates.htmlBody,
          textBody: campaignMessageTemplates.textBody,
        })
        .from(campaignMessageTemplates)
        .where(eq(campaignMessageTemplates.id, communication.templateId))
        .limit(1);
      if (!template) {
        await this.fail(id, event.attempts, 'template_not_found');
        return 'failed';
      }

      subject = template.subject;
      html = template.htmlBody;
      text = template.textBody;
    }

    const canSend = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, id))
        .for('update');
      if (current?.status !== 'processing' || current.attempts !== event.attempts) return false;
      if (
        event.deduplicationKey.startsWith('replacement-shipped:') ||
        event.deduplicationKey.startsWith('replacement-shipment-corrected:')
      ) {
        const [resolution] = await tx
          .select()
          .from(caseResolutions)
          .where(eq(caseResolutions.caseId, event.aggregateId));
        const latest =
          resolution?.shipmentRevision === 1
            ? `replacement-shipped:${resolution.shipmentId}:1`
            : `replacement-shipment-corrected:${resolution?.shipmentId}:${resolution?.shipmentRevision}`;
        if (latest !== event.deduplicationKey) {
          await tx
            .update(outboxEvents)
            .set({ status: 'cancelled', processedAt: new Date() })
            .where(eq(outboxEvents.id, id));
          await tx
            .update(communications)
            .set({ status: 'cancelled' })
            .where(eq(communications.id, communication.id));
          return false;
        }
      }
      await tx
        .update(communications)
        .set({ status: 'sending', updatedAt: new Date() })
        .where(eq(communications.id, communication.id));
      return true;
    });
    if (!canSend) return 'failed';
    const recipient = await this.crypto.decrypt({
      keyVersion: communication.recipientKeyVersion,
      value: communication.recipientEncrypted,
    });

    const result = await this.email.send({
      messageKey: communication.messageKey,
      to: recipient,
      subject,
      html,
      text,
    });

    await db.transaction(async (tx) => {
      const completed = await tx
        .update(outboxEvents)
        .set({ status: 'succeeded', processedAt: new Date() })
        .where(
          and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.status, 'processing'),
            eq(outboxEvents.attempts, event.attempts),
          ),
        )
        .returning({ id: outboxEvents.id });
      if (!completed.length) return;
      await tx
        .update(communications)
        .set({
          status: 'sent',
          providerMessageId: result.providerMessageId,
          sentAt: new Date(),
        })
        .where(
          and(
            eq(communications.id, communication.id),
            inArray(communications.status, ['sending', 'queued']),
          ),
        );
    });
    return 'succeeded';
  }

  private async fail(id: string, currentAttempts: number, errorCode: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [event] = await tx
        .update(outboxEvents)
        .set({
          status: currentAttempts >= MAX_ATTEMPTS ? 'dead_letter' : 'pending',
          lastErrorCode: errorCode,
          availableAt: new Date(Date.now() + Math.min(1000 * 2 ** currentAttempts, 60000)),
          lockedAt: null,
        })
        .where(
          and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.status, 'processing'),
            eq(outboxEvents.attempts, currentAttempts),
          ),
        )
        .returning();
      if (!event) return;
      const commId = event.payload.communicationId;
      if (typeof commId === 'string')
        await tx
          .update(communications)
          .set({
            status: currentAttempts >= MAX_ATTEMPTS ? 'failed' : 'queued',
            providerErrorCode: errorCode,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(communications.id, commId),
              inArray(communications.status, ['sending', 'queued']),
            ),
          );
    });
  }
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 100);
  }
  return (error instanceof Error ? error.name : 'unknown').slice(0, 100);
}
