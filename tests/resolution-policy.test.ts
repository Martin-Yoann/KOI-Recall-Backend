import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { deriveResolutionPolicy } from '../src/modules/resolutions/campaign-remedy-policy.js';
import { readResolutionPolicy } from '../src/modules/resolutions/campaign-remedy-policy-reader.js';
import { DrizzleCaseResolutionService } from '../src/modules/resolutions/drizzle-case-resolution-service.js';
import { RefundExportService } from '../src/modules/refund-exports/service.js';
import { NodeSensitiveDataCrypto } from '../src/platform/crypto/node-sensitive-data-crypto.js';
import { evaluate } from '../src/modules/workflow/policy.js';
import { PERMISSION_NAMES } from '../src/modules/staff/access-policy.js';
import { loadConfig } from '../src/config/env.js';
import type { DatabaseExecutor, DatabaseHandle } from '../src/db/client.js';

const policy = (
  codes: string[],
  requestedType: 'replacement' | 'refund' | null = 'replacement',
  approvedType: 'replacement' | 'refund' | null = null,
) =>
  deriveResolutionPolicy({
    campaignVersionId: 'pinned',
    activeRemedyCodes: codes,
    requestedType,
    approvedType,
  });
describe('campaign-pinned approval policy', () => {
  it.each([{ codes: [] }, { codes: ['replacement', 'unknown'] }, { codes: ['repair_kit'] }])(
    'blocks empty or unsupported remedies %j',
    ({ codes }) => {
      expect(policy(codes).status).toBe('blocked');
    },
  );
  it('normalizes supported remedies deterministically and detects historical mismatches', () => {
    expect(policy(['refund', 'voucher', 'repair', 'replacement']).allowedApprovalTypes).toEqual([
      'replacement',
      'refund',
    ]);
    expect(policy(['replacement'], 'refund').reviewReason).toBe('requested_type_mismatch');
    expect(policy(['replacement'], 'refund', 'refund').reviewReason).toBe('approved_type_mismatch');
  });
  it('fails closed without policy and gives an accurate replacement-only action', () => {
    const state = {
      caseStatus: 'approved' as const,
      subtype: 'standard' as const,
      incidentFlag: false,
      reportabilityStatus: null,
      resolution: {
        requestedType: 'replacement' as const,
        approvedType: null,
        status: 'requested' as const,
      },
    };
    expect(evaluate(state).allowedActions).toEqual(['resolution:cancel']);
    expect(evaluate({ ...state, resolutionPolicy: policy(['replacement']) }).nextAction).toBe(
      'Approve a Replacement resolution.',
    );
    expect(
      evaluate({ ...state, resolutionPolicy: policy(['replacement'], 'refund') }).allowedActions,
    ).not.toContain('resolution:approve');
    expect(
      evaluate({
        ...state,
        resolution: {
          ...state.resolution,
          status: 'approved',
          approvedType: 'replacement',
          workflowVersion: 'no_return_v1',
        },
      }).allowedActions,
    ).toEqual(['resolution:cancel']);
  });
  it('uses a neutral default export permission label', () => {
    expect(PERMISSION_NAMES['case.export']).toBe('Export cases');
  });
  it('requires an explicit valid string to enable refund creation', () => {
    expect(loadConfig({}).REFUND_EXPORTS_ENABLED).toBe(false);
    expect(loadConfig({ REFUND_EXPORTS_ENABLED: 'false' }).REFUND_EXPORTS_ENABLED).toBe(false);
    expect(loadConfig({ REFUND_EXPORTS_ENABLED: 'true' }).REFUND_EXPORTS_ENABLED).toBe(true);
    expect(() => loadConfig({ REFUND_EXPORTS_ENABLED: '1' })).toThrow();
  });
});

describe('SQL approval denial and refund creation gates', () => {
  const pg = new PGlite();
  const db = drizzle(pg);
  const handle = {
    db,
    transaction: (work: Parameters<DatabaseHandle['transaction']>[0]) =>
      db.transaction((tx) => work(tx as unknown as DatabaseExecutor)),
  } as unknown as DatabaseHandle;
  const actor = randomUUID(),
    campaign = randomUUID(),
    oldVersion = randomUUID(),
    newVersion = randomUUID(),
    caseId = randomUUID();
  const crypto = new NodeSensitiveDataCrypto(
    Buffer.alloc(32, 3).toString('base64'),
    Buffer.alloc(32, 4).toString('base64'),
  );
  const writer = new DrizzleCaseResolutionService(handle, crypto);
  beforeAll(async () => {
    const journal = JSON.parse(
      readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ tag: string }> };
    for (const entry of journal.entries)
      await pg.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
    await pg.query(
      `INSERT INTO staff_users(id,email,email_lookup_hash,display_name,role) VALUES ($1,'test@example.invalid','test-hash','Test','ADMIN')`,
      [actor],
    );
    await pg.query(
      `INSERT INTO recall_campaigns(id,slug,code) VALUES ($1,'isolated-policy-test','POLICYTEST')`,
      [campaign],
    );
    await pg.query(
      `INSERT INTO campaign_versions(id,campaign_id,version_number,status) VALUES ($1,$3,1,'published'),($2,$3,2,'published')`,
      [oldVersion, newVersion, campaign],
    );
    await pg.query(
      `INSERT INTO campaign_remedy_options(campaign_version_id,code,display_name,active) VALUES ($1,'replacement','Replacement',true),($2,'refund','Refund',true)`,
      [oldVersion, newVersion],
    );
    await pg.query(
      `INSERT INTO recall_cases(id,public_reference,campaign_id,campaign_version_id,locale,status) VALUES ($1,'KOI-TEST-12345678',$3,$2,'en-US','approved')`,
      [caseId, oldVersion, campaign],
    );
    await pg.query(
      `INSERT INTO case_resolutions(case_id,requested_type,status) VALUES ($1,'replacement','requested')`,
      [caseId],
    );
  }, 60000);
  afterAll(async () => {
    await pg.close();
  });
  it('uses the case version even when a newer published version allows refund', async () => {
    expect(
      (await readResolutionPolicy(db as unknown as DatabaseExecutor, caseId)).allowedApprovalTypes,
    ).toEqual(['replacement']);
    await expect(
      writer.approve({
        caseId,
        type: 'refund',
        expectedVersion: 1,
        actorUserId: actor,
        actorRole: 'ADMIN',
        note: 'Do not store this private note',
        refundAmountMinor: 100,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(
      (await pg.query('SELECT status,version FROM case_resolutions WHERE case_id=$1', [caseId]))
        .rows[0],
    ).toMatchObject({ status: 'requested', version: 1 });
    const audit = (
      await pg.query('SELECT resource_id,outcome,reason_code,metadata FROM admin_audit_events')
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      outcome: 'denied',
      reason_code: 'resolution_type_not_allowed',
      resource_id: 'KOI-TEST-12345678',
    });
    expect(JSON.stringify(audit)).not.toContain('private note');
  });
  it('keeps optimistic conflicts ahead of policy checks and does not audit them as remedy denial', async () => {
    await expect(
      writer.approve({
        caseId,
        type: 'refund',
        expectedVersion: 99,
        actorUserId: actor,
        actorRole: 'ADMIN',
        note: 'Conflict test only',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await pg.query<{ n: number }>('SELECT count(*)::int n FROM admin_audit_events')).rows[0]!.n,
    ).toBe(1);
  });
  it('rejects disabled refund export before opening a business transaction and records denial', async () => {
    const transaction = vi.fn();
    const service = new RefundExportService({ ...handle, transaction });
    await expect(
      service.export({
        actorUserId: actor,
        actorRole: 'ADMIN',
        purpose: 'Private finance purpose',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(transaction).not.toHaveBeenCalled();
    const audit = (
      await pg.query(
        "SELECT outcome,reason_code,metadata FROM admin_audit_events WHERE action='refund.export'",
      )
    ).rows;
    expect(audit[0]).toMatchObject({ outcome: 'denied', reason_code: 'refund_export_disabled' });
    expect(JSON.stringify(audit)).not.toContain('Private finance');
    await expect(service.listBatches()).resolves.toEqual([]);
  });
  it('rolls back a valid approval when its success audit fails, then approves normally', async () => {
    await pg.exec(
      "CREATE FUNCTION fail_policy_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END; $$ LANGUAGE plpgsql; CREATE TRIGGER fail_audit BEFORE INSERT ON admin_audit_events FOR EACH ROW EXECUTE FUNCTION fail_policy_audit()",
    );
    try {
      await expect(
        writer.approve({
          caseId,
          type: 'replacement',
          expectedVersion: 1,
          actorUserId: actor,
          actorRole: 'ADMIN',
          note: 'Replacement approval test',
        }),
      ).rejects.toThrow();
      expect(
        (await pg.query('SELECT status,version FROM case_resolutions WHERE case_id=$1', [caseId]))
          .rows[0],
      ).toMatchObject({ status: 'requested', version: 1 });
      expect(
        (await pg.query<{ n: number }>('SELECT count(*)::int n FROM case_events')).rows[0]!.n,
      ).toBe(0);
    } finally {
      await pg.exec('DROP TRIGGER fail_audit ON admin_audit_events');
    }
    await expect(
      writer.approve({
        caseId,
        type: 'replacement',
        expectedVersion: 1,
        actorUserId: actor,
        actorRole: 'ADMIN',
        note: 'Replacement approval test',
      }),
    ).resolves.toMatchObject({ approvedType: 'replacement', status: 'approved', version: 2 });
  });
  it('requires an exact active replacement remedy when enrolling legacy fulfillment', async () => {
    const input = {
      caseId,
      policyVersionId: newVersion,
      expectedVersion: 2,
      reason: 'Verified legacy replacement',
      actorUserId: actor,
      actorRole: 'ADMIN' as const,
    };
    for (const code of ['refund', 'repair', 'unknown']) {
      await pg.query('UPDATE campaign_remedy_options SET code=$2 WHERE campaign_version_id=$1', [
        newVersion,
        code,
      ]);
      await expect(
        handle.transaction((tx) => writer.adoptVerifiedLegacy(tx, input)),
      ).rejects.toMatchObject({ status: 422 });
    }
    expect(
      (
        await pg.query('SELECT workflow_version,version FROM case_resolutions WHERE case_id=$1', [
          caseId,
        ])
      ).rows[0],
    ).toMatchObject({ workflow_version: null, version: 2 });
  });
  it('does not retroactively block completion of an approved legacy replacement', async () => {
    await pg.query('UPDATE campaign_remedy_options SET active=false WHERE campaign_version_id=$1', [
      oldVersion,
    ]);
    await expect(
      writer.recordExternalCompletion({
        caseId,
        expectedVersion: 2,
        actorUserId: actor,
        actorRole: 'ADMIN',
        note: 'Historical fulfillment completed',
        externalReference: 'LOCAL-ONLY',
      }),
    ).resolves.toMatchObject({ status: 'externally_completed', version: 3 });
  });

  it('preserves explicit enabled reconciliation and deduplication for completed historical refunds', async () => {
    // A historical fact may disagree with its pinned remedy. It remains reconcilable.
    await pg.query(
      "UPDATE case_resolutions SET requested_type='refund',approved_type='refund',refund_amount_minor=1234,currency='USD',status='externally_completed',completed_by_staff_user_id=$2,completed_at=now() WHERE case_id=$1",
      [caseId, actor],
    );
    const enabled = new RefundExportService(handle, true);
    const input = {
      actorUserId: actor,
      actorRole: 'ADMIN' as const,
      purpose: 'Historical reconciliation test',
    };
    const first = await enabled.export(input);
    expect(first.rowCount).toBe(1);
    expect(first.csv).toContain('1234,USD');
    expect((await enabled.export(input)).rowCount).toBe(0);
    expect((await enabled.export({ ...input, includeExported: true })).rowCount).toBe(1);
    expect(await enabled.listBatches()).toHaveLength(2);
  });
});
