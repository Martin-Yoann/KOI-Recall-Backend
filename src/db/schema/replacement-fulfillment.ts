import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { caseResolutions } from './resolutions.js';
import { staffUsers } from './staff.js';

export const shippingCarriers = pgTable(
  'shipping_carriers',
  {
    code: varchar('code', { length: 40 }).primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    officialHosts: jsonb('official_hosts').$type<string[]>().notNull(),
    trackingUrlTemplate: text('tracking_url_template'),
    trackingHomepageUrl: text('tracking_homepage_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('shipping_carriers_code_chk', sql`${t.code} ~ '^[a-z0-9][a-z0-9_-]{0,39}$'`)],
);

/** Append-only encrypted revisions; the original submission is never rewritten. */
export const replacementDeliveryContactRevisions = pgTable(
  'replacement_delivery_contact_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    resolutionId: uuid('resolution_id')
      .notNull()
      .references(() => caseResolutions.id, { onDelete: 'restrict' }),
    revision: integer('revision').notNull(),
    encryptedContact: text('encrypted_contact').notNull(),
    keyVersion: varchar('key_version', { length: 40 }).notNull(),
    encryptedReason: text('encrypted_reason').notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('replacement_contact_revision_uidx').on(t.resolutionId, t.revision),
    check('replacement_contact_revision_chk', sql`${t.revision} > 0`),
  ],
);

export const replacementShipmentImports = pgTable(
  'replacement_shipment_imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fileHash: varchar('file_hash', { length: 64 }).notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
    status: varchar('status', { length: 24 }).notNull().default('preview'),
    idempotencyKeyHash: varchar('idempotency_key_hash', { length: 64 }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    committedAt: timestamp('committed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('replacement_import_idempotency_uidx').on(t.actorUserId, t.idempotencyKeyHash),
    check(
      'replacement_import_status_chk',
      sql`${t.status} in ('preview', 'queued', 'processing', 'completed')`,
    ),
  ],
);

export const replacementShipmentImportRows = pgTable(
  'replacement_shipment_import_rows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    importId: uuid('import_id')
      .notNull()
      .references(() => replacementShipmentImports.id, { onDelete: 'restrict' }),
    rowNumber: integer('row_number').notNull(),
    encryptedInput: text('encrypted_input').notNull(),
    keyVersion: varchar('key_version', { length: 40 }).notNull(),
    expectedVersion: integer('expected_version'),
    manifestDigest: varchar('manifest_digest', { length: 64 }),
    outcome: varchar('outcome', { length: 24 }),
    errorCode: varchar('error_code', { length: 80 }),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    attempts: integer('attempts').notNull().default(0),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('replacement_import_row_uidx').on(t.importId, t.rowNumber),
    index('replacement_import_row_pending_idx').on(t.importId, t.outcome, t.leaseUntil),
    check('replacement_import_row_number_chk', sql`${t.rowNumber} > 0`),
    check(
      'replacement_import_row_outcome_chk',
      sql`${t.outcome} is null or ${t.outcome} in ('recorded', 'unchanged', 'validation_error', 'conflict', 'failed')`,
    ),
  ],
);
