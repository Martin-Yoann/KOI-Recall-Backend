/* eslint-disable @typescript-eslint/require-await -- test fakes return resolved values synchronously */
import { describe, expect, it } from 'vitest';

import type { DisposalService } from '../src/modules/disposal/service.js';
import { makeDisposalFake } from './helpers/disposal-fake.js';

import {
  accessPolicySchema,
  defaultAccessPolicy,
  effectivePermissions,
  OWNER_EMAIL,
  type AccessPolicySnapshot,
} from '../src/modules/staff/access-policy.js';
import { ClaimConflictError } from '../src/shared/errors.js';
import { createApp } from '../src/app.js';
import { createPlaceholderRegistry, type ApplicationRegistry } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import type { AdminService } from '../src/modules/admin/service.js';
import type { AuditEvent, AuditQuery, AuditService } from '../src/modules/staff/audit-service.js';
import type { StaffService, StaffUser } from '../src/modules/staff/service.js';
import type { SensitiveDataCryptoPort } from '../src/platform/crypto/port.js';
import { ClaimValidationError } from '../src/shared/errors.js';

/**
 * ADR-0004 B-end RBAC: covers the staff-session path, role-based permission
 * gating, masked vs raw PII tiering, the denied-audit row, and M2 dual-mode
 * (legacy ADMIN_API_KEY still accepted on the migrated routes). Uses in-memory
 * fakes — no DB. The crypto fake HMACs deterministically so tokens resolve.
 */

const ADMIN_KEY = 'admin-secret';

// --- deterministic crypto fake (no real AEAD; HMAC-like for email/token) ---

const cryptoFake: SensitiveDataCryptoPort = {
  encrypt(plaintext: string) {
    return Promise.resolve({ keyVersion: 'v1', value: `enc:${plaintext}` });
  },
  decrypt(ciphertext) {
    const v = ciphertext.value;
    return Promise.resolve(v.startsWith('enc:') ? v.slice(4) : v);
  },
  lookupHash(value: string) {
    return Promise.resolve(`h:${value}`);
  },
};

// --- staff service fake: lets the test pre-seed a user and its session ---

function makeStaffFake(): StaffService & {
  users: Map<string, StaffUser>;
  /** Map of token (plaintext) -> userId, simulating a session row. */
  sessions: Map<string, { userId: string; role: StaffUser['role']; sessionId: string }>;
} {
  const users = new Map<string, StaffUser>();
  const sessions = new Map<
    string,
    {
      userId: string;
      role: StaffUser['role'];
      sessionId: string;
      email: string;
      displayName: string;
    }
  >();
  return {
    users,
    sessions,
    async login(email) {
      const user = [...users.values()].find((u) => u.email === email);
      if (!user) return null;
      const token = `tok-${user.id}`;
      sessions.set(token, {
        userId: user.id,
        role: user.role,
        sessionId: `sess-${user.id}`,
        email: user.email,
        displayName: user.displayName,
      });
      return { token, sessionId: `sess-${user.id}`, expiresAt: '2099-01-01T00:00:00.000Z' };
    },
    async resolveSession(token) {
      const s = sessions.get(token);
      if (!s) return null;
      return {
        userId: s.userId,
        sessionId: s.sessionId,
        role: s.role,
        displayName: s.displayName,
        email: s.email,
        expiresAt: '2099-01-01T00:00:00.000Z',
      };
    },
    async touchSession() {},
    async revokeSession(sessionId) {
      for (const [tok, s] of sessions) if (s.sessionId === sessionId) sessions.delete(tok);
    },
    async revokeAllSessions() {},
    async changePassword({ currentPassword }) {
      if (currentPassword !== 'password1234')
        throw new ClaimValidationError('The current password is incorrect.');
      return Promise.resolve();
    },
    async refreshSession(sessionId) {
      for (const [, s] of sessions)
        if (s.sessionId === sessionId)
          return { token: `tok-${s.userId}`, sessionId, expiresAt: '2099-01-01T00:00:00.000Z' };
      return null;
    },
    async listStaff() {
      return [...users.values()];
    },
    async createStaffUser(input) {
      const user: StaffUser = {
        id: `u-${users.size + 1}`,
        email: input.email,
        displayName: input.displayName,
        role: input.role,
        accessRoleIds: input.accessRoleIds ?? null,
        isOwner: input.email === OWNER_EMAIL,
        status: 'active',
        lastLoginAt: null,
        avatarDataUrl: null,
      };
      users.set(user.id, user);
      return user;
    },
    async updateStaffUser(userId, input) {
      const u = users.get(userId);
      if (!u) throw new Error('not found');
      const updated = { ...u, ...input };
      users.set(userId, updated);
      return updated;
    },
    async deleteStaffUser(userId, actorUserId) {
      if (userId === actorUserId) throw new Error('cannot delete yourself');
      if (!users.has(userId)) throw new Error('not found');
      users.delete(userId);
    },
    async getStaffUserByEmail(email) {
      return [...users.values()].find((u) => u.email === email) ?? null;
    },
  };
}

function makeAuditFake(): AuditService & { events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  return {
    events,
    async record(input) {
      events.push({
        id: `e-${events.length + 1}`,
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        metadata: input.metadata ?? {},
        occurredAt: new Date().toISOString(),
      });
    },
    async query(query: AuditQuery) {
      const events2 = events.filter(
        (e) =>
          (!query.action || e.action === query.action) &&
          (!query.resourceId || e.resourceId === query.resourceId) &&
          (!query.actorUserId || e.actorUserId === query.actorUserId),
      );
      return { events: events2, total: events2.length, nextCursor: null };
    },
  };
}

function makeFailingAuditFake(): AuditService {
  return {
    record() {
      return Promise.reject(new Error('audit unavailable'));
    },
    query() {
      return Promise.resolve({ events: [], total: 0, nextCursor: null });
    },
  };
}

function makeAdminFake(): AdminService & { detailTierByRef: Map<string, 'masked' | 'raw'> } {
  const detailTierByRef = new Map<string, 'masked' | 'raw'>();
  return {
    detailTierByRef,
    async listCases() {
      return { cases: [], total: 0, nextCursor: null };
    },
    async listIncidents() {
      return { incidents: [], total: 0, nextCursor: null };
    },
    async getIncidentDetail() {
      return null;
    },
    async listCampaigns() {
      return [];
    },
    async exportCases() {
      return [];
    },
    async closeReportabilityReview() {},
    async getCaseDetail({ caseReference, viewerRole, piiLevel }) {
      const tier =
        piiLevel === 'raw' && (viewerRole === 'MANAGER' || viewerRole === 'ADMIN')
          ? 'raw'
          : 'masked';
      detailTierByRef.set(caseReference, tier);
      return {
        resolutionPolicy: {
          campaignVersionId: '00000000-0000-4000-8000-000000000001',
          status: 'blocked',
          allowedApprovalTypes: [],
          blockingReason: 'campaign_remedy_unavailable',
          reviewReason: null,
        },
        caseReference,
        status: 'submitted',
        subtype: 'standard',
        incidentFlag: false,
        submittedAt: '2026-08-10T00:00:00.000Z',
        assignedToStaffUserId: null,
        assignedAt: null,
        consumer: {
          piiTier: tier,
          firstName: tier === 'raw' ? 'Jane' : 'J•',
          lastName: tier === 'raw' ? 'Doe' : 'D•',
          email: tier === 'raw' ? 'jane@example.com' : 'j•••@e•••••.com',
        },
      };
    },
    async assignCase() {},
    async listCaseEscalations() {
      return [];
    },
    async openCaseEscalation() {
      return { escalationId: 'escalation-1' };
    },
    async closeCaseEscalation() {},
    async transitionCaseStatus() {},
  };
}

function makeAdminTransactions(
  admin: AdminService,
  staff: StaffService,
  audit: AuditService,
  disposal: DisposalService = makeDisposalFake(),
) {
  return {
    run: <T>(
      work: (services: {
        admin: AdminService;
        staff: StaffService;
        audit: AuditService;
        disposal: DisposalService;
      }) => Promise<T>,
    ) => work({ admin, staff, audit, disposal }),
  };
}

function appWith(opts: {
  refundExports?: ApplicationRegistry['services']['refundExports'];
  refundExportsEnabled?: boolean;
  staff?: StaffService;
  audit?: AuditService;
  admin?: AdminService;
  crypto?: SensitiveDataCryptoPort;
  /** Defaults to the refusing stub; override one method to exercise a route. */
  disposal?: DisposalService;
}) {
  const base = createPlaceholderRegistry();
  const registry: ApplicationRegistry = {
    operationalConfig: { refundExportCreationEnabled: opts.refundExportsEnabled ?? false },
    services: {
      ...base.services,
      ...(opts.refundExports ? { refundExports: opts.refundExports } : {}),
      ...(opts.admin ? { admin: opts.admin } : {}),
      ...(opts.staff ? { staff: opts.staff } : {}),
      ...(opts.audit ? { audit: opts.audit } : {}),
      // The disposal routes read the service straight off the registry, while the
      // transactional admin paths receive it through the runner — so both have to
      // see the same instance.
      ...(opts.disposal ? { disposal: opts.disposal } : {}),
      ...(opts.admin && opts.staff && opts.audit
        ? {
            adminTransactions: makeAdminTransactions(
              opts.admin,
              opts.staff,
              opts.audit,
              opts.disposal,
            ),
          }
        : {}),
    },
    platform: { ...base.platform, crypto: opts.crypto ?? cryptoFake },
  };
  return createApp({
    config: loadConfig({
      CORS_ALLOWED_ORIGINS: 'https://consumer.example.com',
      ADMIN_API_KEY: ADMIN_KEY,
    }),
    registry,
  });
}

describe('B-end RBAC (ADR-0004)', () => {
  it('rejects a request with no auth on /admin/* with 401', async () => {
    const app = appWith({ admin: makeAdminFake(), staff: makeStaffFake() });
    const res = await app.request('/admin/cases');
    expect(res.status).toBe(401);
  });

  it('accepts the legacy ADMIN_API_KEY as a full administrator (M2 dual-mode)', async () => {
    const admin = makeAdminFake();
    const app = appWith({ admin, staff: makeStaffFake() });
    const res = await app.request('/admin/cases', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
  });

  it('rejects the legacy ADMIN_API_KEY on net-new staff-management routes', async () => {
    const app = appWith({
      admin: makeAdminFake(),
      staff: makeStaffFake(),
      audit: makeAuditFake(),
    });
    const response = await app.request('/admin/staff', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });

    expect(response.status).toBe(401);
  });

  it('rejects the legacy ADMIN_API_KEY on net-new raw-PII routes', async () => {
    const app = appWith({
      admin: makeAdminFake(),
      staff: makeStaffFake(),
      audit: makeAuditFake(),
    });
    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });

    expect(response.status).toBe(401);
  });

  it('resolves a staff session token and enforces role permissions', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    const manager = await staff.createStaffUser({
      email: 'manager@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const adminUser = await staff.createStaffUser({
      email: 'admin@x.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const managerToken = (await staff.login('manager@x.com', 'password1234'))!.token;
    const adminToken = (await staff.login('admin@x.com', 'password1234'))!.token;

    const app = appWith({ admin, staff, audit });

    const adminLogin = await app.request('/admin/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@x.com', password: 'password1234' }),
    });
    expect(adminLogin.status).toBe(201);
    expect(await adminLogin.json()).toMatchObject({
      staffUserId: adminUser.id,
      displayName: 'Admin',
      role: 'ADMIN',
    });

    // MANAGER can read and manage business data.
    const queue = await app.request('/admin/cases', {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    expect(queue.status).toBe(200);
    const exportRes = await app.request('/admin/cases/export', {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    expect(exportRes.status).toBe(200);

    // MANAGER can view the staff directory, but cannot mutate staff accounts.
    const staffRes = await app.request('/admin/staff', {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    expect(staffRes.status).toBe(200);
    expect(((await staffRes.json()) as { staff: StaffUser[] }).staff).toHaveLength(2);

    const managerCreate = await app.request('/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'blocked@x.com',
        displayName: 'Blocked',
        role: 'MANAGER',
        password: 'password1234',
      }),
    });
    expect(managerCreate.status).toBe(403);

    const managerUpdate = await app.request(`/admin/staff/${adminUser.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'MANAGER' }),
    });
    expect(managerUpdate.status).toBe(403);

    const managerDelete = await app.request(`/admin/staff/${adminUser.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    expect(managerDelete.status).toBe(403);

    const managerRevoke = await app.request(`/admin/sessions/by-user/${adminUser.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    expect(managerRevoke.status).toBe(403);

    // ADMIN can read audit events and manage staff accounts.
    const auditRes = await app.request('/admin/audit-events', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(auditRes.status).toBe(200);
    const createRes = await app.request('/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'new@x.com',
        displayName: 'New',
        role: 'MANAGER',
        password: 'password1234',
      }),
    });
    expect(createRes.status).toBe(201);
    expect(manager.id).not.toBe(adminUser.id);
  });

  it('audits logout in the same authenticated session flow', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    const user = await staff.createStaffUser({
      email: 'logout@example.com',
      displayName: 'Logout',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('logout@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const response = await app.request('/admin/sessions', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(204);
    expect(audit.events).toContainEqual(
      expect.objectContaining({
        actorUserId: user.id,
        action: 'session.revoke',
        outcome: 'success',
      }),
    );
  });

  it('audits session refresh', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    const user = await staff.createStaffUser({
      email: 'refresh@example.com',
      displayName: 'Refresh',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('refresh@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const response = await app.request('/admin/sessions/refresh', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      staffUserId: user.id,
      displayName: 'Refresh',
      role: 'MANAGER',
    });
    expect(audit.events).toContainEqual(
      expect.objectContaining({
        actorUserId: user.id,
        action: 'session.refresh',
        outcome: 'success',
      }),
    );
  });

  it('returns raw PII for MANAGER and ADMIN only on an explicit raw request, with raw-view audits', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'manager-pii@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    await staff.createStaffUser({
      email: 'admin-pii@x.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const managerToken = (await staff.login('manager-pii@x.com', 'password1234'))!.token;
    const adminToken = (await staff.login('admin-pii@x.com', 'password1234'))!.token;

    const app = appWith({ admin, staff, audit });
    const ref = 'KOI-7N4Q-A91M2X6P';

    // Default and explicit masked reads stay masked for every role.
    for (const query of ['', '?pii=masked']) {
      const maskedResponse = await app.request(`/admin/cases/${ref}${query}`, {
        headers: { Authorization: `Bearer ${managerToken}` },
      });
      expect(maskedResponse.status).toBe(200);
      const maskedBody = (await maskedResponse.json()) as {
        case: { consumer: { piiTier: string; firstName: string } };
      };
      expect(maskedBody.case.consumer.piiTier).toBe('masked');
      expect(maskedBody.case.consumer.firstName).toBe('J•');
    }

    for (const token of [managerToken, adminToken]) {
      const response = await app.request(`/admin/cases/${ref}?pii=raw`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        case: { consumer: { firstName: string; piiTier: string } };
      };
      expect(body.case.consumer.piiTier).toBe('raw');
      expect(body.case.consumer.firstName).toBe('Jane');
    }
    expect(audit.events.filter((e) => e.action === 'pii.view_raw')).toHaveLength(2);
  });

  it('rejects an unknown pii tier with 422', async () => {
    const staff = makeStaffFake();
    await staff.createStaffUser({
      email: 'manager-pii@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('manager-pii@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeAuditFake() });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P?pii=decrypted', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(422);
  });

  it('fails closed when the raw-PII audit write fails', async () => {
    const staff = makeStaffFake();
    await staff.createStaffUser({
      email: 'compliance@example.com',
      displayName: 'Compliance',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeFailingAuditFake() });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P?pii=raw', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(500);
  });

  it('fails closed when the assignment audit write fails', async () => {
    const staff = makeStaffFake();
    await staff.createStaffUser({
      email: 'reviewer@example.com',
      displayName: 'Reviewer',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('reviewer@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeFailingAuditFake() });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/assign', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ staffUserId: null }),
    });

    expect(response.status).toBe(500);
  });

  it('rejects an invalid staff role before calling the database service', async () => {
    const staff = makeStaffFake();
    await staff.createStaffUser({
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login('admin@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeAuditFake() });

    const response = await app.request('/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'new@example.com',
        displayName: 'New',
        role: 'superuser',
        password: 'password1234',
      }),
    });

    expect(response.status).toBe(422);
    expect(staff.users.size).toBe(1);
  });

  it('rejects an invalid staff status before calling the database service', async () => {
    const staff = makeStaffFake();
    const adminUser = await staff.createStaffUser({
      email: 'admin-status@example.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login('admin-status@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeAuditFake() });

    const response = await app.request(`/admin/staff/${adminUser.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'deleted' }),
    });

    expect(response.status).toBe(422);
    expect(staff.users.get(adminUser.id)?.status).toBe('active');
  });

  it('rejects a staff password shorter than twelve characters', async () => {
    const staff = makeStaffFake();
    await staff.createStaffUser({
      email: 'admin-password@example.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login('admin-password@example.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit: makeAuditFake() });

    const response = await app.request('/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'short-password@example.com',
        displayName: 'Short Password',
        role: 'MANAGER',
        password: 'too-short',
      }),
    });

    expect(response.status).toBe(422);
    expect(staff.users.size).toBe(1);
  });

  it('lets an administrator read audit events and manage staff', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    const admin = makeAdminFake();
    const adminUser = await staff.createStaffUser({
      email: 'a@x.com',
      displayName: 'Admin',
      role: 'ADMIN',
      password: 'password1234',
    });
    const adminToken = (await staff.login('a@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    // Administrator can list audit events.
    const auditRes = await app.request('/admin/audit-events', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(auditRes.status).toBe(200);

    // Administrator can create another staff user.
    const createRes = await app.request('/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'new@x.com',
        displayName: 'New',
        role: 'MANAGER',
        password: 'password1234',
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as { staff: StaffUser };
    expect(createBody.staff.role).toBe('MANAGER');

    // The staff.create action is audited.
    const createAudit = audit.events.find((e) => e.action === 'staff.create');
    expect(createAudit).toBeTruthy();
    expect(createAudit?.actorUserId).toBe(adminUser.id);
  });

  it('lists incidents for a viewer via GET /admin/incidents', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    admin.listIncidents = () =>
      Promise.resolve({
        incidents: [
          {
            id: 'i-1',
            caseReference: 'KOI-7N4Q-A91M2X6P',
            caseStatus: 'triage',
            answer: 'yes',
            eventTypes: ['burn'],
            injurySeverity: 'moderate',
            medicalTreatment: 'yes',
            occurredAt: '2026-08-01T00:00:00.000Z',
            createdAt: '2026-08-02T00:00:00.000Z',
            reportability: {
              id: 'r-1',
              status: 'pending',
              cpscReference: null,
              filedAt: null,
              decisionAt: null,
            },
          },
        ],
        total: 1,
        nextCursor: null,
      });
    await staff.createStaffUser({
      email: 'v2@x.com',
      displayName: 'Viewer2',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('v2@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit: makeAuditFake() });

    const res = await app.request('/admin/incidents', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { incidents: Array<{ id: string; caseReference: string }> };
    expect(body.incidents[0]?.caseReference).toBe('KOI-7N4Q-A91M2X6P');
  });

  it('lists campaigns for a viewer via GET /admin/campaigns', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    admin.listCampaigns = () =>
      Promise.resolve([
        {
          id: 'c-1',
          slug: 'music-lollipop-demo-2026',
          code: 'KOI-ML-2026',
          status: 'active',
          launchAt: '2026-01-01T00:00:00.000Z',
          closeAt: null,
          title: 'Music Lollipop Recall',
          caseCount: 12,
        },
      ]);
    await staff.createStaffUser({
      email: 'v3@x.com',
      displayName: 'Viewer3',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('v3@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit: makeAuditFake() });

    const res = await app.request('/admin/campaigns', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { campaigns: Array<{ slug: string; caseCount: number }> };
    expect(body.campaigns[0]?.slug).toBe('music-lollipop-demo-2026');
    expect(body.campaigns[0]?.caseCount).toBe(12);
  });

  it('requires a note when transitioning to need_info and forwards it otherwise', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    const forwarded: Array<{ nextStatus: string; note?: string }> = [];
    admin.transitionCaseStatus = (_ref, nextStatus, _userId, note) => {
      forwarded.push({ nextStatus, ...(note !== undefined ? { note } : {}) });
      return Promise.resolve();
    };
    await staff.createStaffUser({
      email: 'r3@x.com',
      displayName: 'Reviewer3',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('r3@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    // need_info without a note is rejected with 422.
    const withoutNote = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'need_info' }),
    });
    expect(withoutNote.status).toBe(422);

    // need_info with a short note is rejected with 422.
    const shortNote = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'need_info', note: 'short' }),
    });
    expect(shortNote.status).toBe(422);

    // A valid note is forwarded to the service.
    const withNote = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'need_info',
        note: 'Please provide a photo of the lot code.',
      }),
    });
    expect(withNote.status).toBe(204);
    expect(forwarded).toEqual([
      {
        nextStatus: 'need_info',
        note: 'Please provide a photo of the lot code.',
      },
    ]);

    // Transitions to other states carry an optional note too.
    const triage = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'triage', note: 'Product anomaly suspected.' }),
    });
    expect(triage.status).toBe(204);
    expect(forwarded[1]).toEqual({ nextStatus: 'triage', note: 'Product anomaly suspected.' });
  });

  it('requires a consumer-visible reason for rejected / duplicate / withdrawn', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    const forwarded: Array<{ nextStatus: string; note?: string }> = [];
    admin.transitionCaseStatus = (_ref, nextStatus, _userId, note) => {
      forwarded.push({ nextStatus, ...(note !== undefined ? { note } : {}) });
      return Promise.resolve();
    };
    await staff.createStaffUser({
      email: 'r4@x.com',
      displayName: 'Reviewer4',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('r4@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    for (const status of ['rejected', 'duplicate', 'withdrawn']) {
      const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      expect(response.status).toBe(422);
    }

    const withReason = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'rejected',
        note: 'The product was outside the recalled lot range.',
      }),
    });
    expect(withReason.status).toBe(204);
    expect(forwarded).toEqual([
      {
        nextStatus: 'rejected',
        note: 'The product was outside the recalled lot range.',
      },
    ]);
  });

  it('binds admins to the same reason requirement on forced transitions', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    const forwarded: Array<{ nextStatus: string; note?: string; bypass?: boolean }> = [];
    admin.transitionCaseStatus = (_ref, nextStatus, _userId, note, bypass) => {
      forwarded.push({
        nextStatus,
        ...(note !== undefined ? { note } : {}),
        ...(bypass ? { bypass: true } : {}),
      });
      return Promise.resolve();
    };
    await staff.createStaffUser({
      email: 'a9@x.com',
      displayName: 'Admin9',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login('a9@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    // Forcing bypasses the workflow matrix, never the consumer notice: an
    // admin rejection without a reason is rejected too.
    const withoutReason = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected' }),
    });
    expect(withoutReason.status).toBe(422);

    const withReason = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'rejected',
        note: 'The product was outside the recalled lot range.',
      }),
    });
    expect(withReason.status).toBe(204);

    // `closed` depends on the resolution row, so the route forwards it and
    // the service owns that rule.
    const closure = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    expect(closure.status).toBe(204);
    expect(forwarded).toEqual([
      {
        nextStatus: 'rejected',
        note: 'The product was outside the recalled lot range.',
        bypass: true,
      },
      { nextStatus: 'closed', bypass: true },
    ]);
  });

  it('records a replacement shipment and rejects an invalid tracking number', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    const forwarded: Array<Record<string, unknown>> = [];
    admin.recordShipment = (caseRef, input) => {
      forwarded.push({ caseRef, ...input });
      return Promise.resolve({
        id: '11111111-1111-4111-8111-111111111112',
        caseId: '11111111-1111-4111-8111-111111111113',
        requestedType: 'replacement',
        requestedRemedyOptionId: null,
        approvedType: 'replacement',
        status: 'approved',
        refundAmountMinor: null,
        currency: null,
        approvedByStaffUserId: null,
        approvedAt: null,
        externalReference: null,
        completedByStaffUserId: null,
        completedAt: null,
        trackingNumber: 'TRK-000-001',
        shippedAt: '2026-09-10T09:00:00.000Z',
        version: 4,
      });
    };
    await staff.createStaffUser({
      email: 'mgr-ship@x.com',
      displayName: 'Manager Ship',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('mgr-ship@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    const invalid = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/resolution/shipment', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackingNumber: 'ab', expectedVersion: 3 }),
    });
    expect(invalid.status).toBe(422);

    const recorded = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/resolution/shipment', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackingNumber: '  TRK-000-001  ', expectedVersion: 3 }),
    });
    expect(recorded.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({
      caseRef: 'KOI-7N4Q-A91M2X6P',
      trackingNumber: 'TRK-000-001',
      expectedVersion: 3,
      actorRole: 'MANAGER',
    });
    expect(typeof forwarded[0]?.actorUserId).toBe('string');
    const body = (await recorded.json()) as { resolution: { trackingNumber: string } };
    expect(body.resolution.trackingNumber).toBe('TRK-000-001');
  });

  it('mints an audited evidence access URL for a case document', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    const audit = makeAuditFake();
    let requestedCaseRef: string | undefined;
    admin.getDocumentAccess = (caseRef, _documentId) => {
      requestedCaseRef = caseRef;
      return Promise.resolve({
        documentId: '11111111-1111-4111-8111-111111111111',
        fileName: 'receipt.png',
        contentType: 'image/png',
        url: 'https://blob.example.test/drafts/x/receipt.png',
        downloadUrl: 'https://blob.example.test/drafts/x/receipt.png?download=1',
      });
    };
    await staff.createStaffUser({
      email: 'mgr@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('mgr@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit });

    const res = await app.request(
      '/admin/cases/KOI-7N4Q-A91M2X6P/documents/11111111-1111-4111-8111-111111111111/url',
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; fileName: string };
    expect(body.url).toContain('blob.example.test');
    expect(body.fileName).toBe('receipt.png');
    expect(requestedCaseRef).toBe('KOI-7N4Q-A91M2X6P');

    // The access mint is audited (document.download).
    expect(audit.events).toContainEqual(
      expect.objectContaining({ action: 'document.download', outcome: 'success' }),
    );
  });

  it('rejects a malformed document id and missing documents with 404', async () => {
    const staff = makeStaffFake();
    const admin = makeAdminFake();
    admin.getDocumentAccess = () => Promise.resolve(null);
    await staff.createStaffUser({
      email: 'mgr2@x.com',
      displayName: 'Manager2',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('mgr2@x.com', 'password1234'))!.token;
    const app = appWith({ admin, staff, audit: makeAuditFake() });

    const malformed = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/documents/not-a-uuid/url', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(malformed.status).toBe(422);

    const missing = await app.request(
      '/admin/cases/KOI-7N4Q-A91M2X6P/documents/11111111-1111-4111-8111-111111111111/url',
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(missing.status).toBe(404);
  });

  it('lets a staff user change their own password (audited)', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'changepw@x.com',
      displayName: 'ChangePw',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login('changepw@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const ok = await app.request('/admin/profile/password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'password1234', newPassword: 'newpassword1234' }),
    });
    expect(ok.status).toBe(204);
    expect(audit.events).toContainEqual(
      expect.objectContaining({ action: 'staff.change_password', outcome: 'success' }),
    );

    // wrong current password -> 422
    const bad = await app.request('/admin/profile/password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'newpassword1234' }),
    });
    expect(bad.status).toBe(422);
  });

  // D16: the console hiding a control is not the enforcement. A role holding none
  // of the disposal permissions is refused by the server on every route, and the
  // refusal is recorded rather than silent.
  // The audit trail is readable by every internal role, so the operator's note about a
  // case must not be copied into it. The note still reaches the transition record and
  // the consumer's email; this case is about the copy that has no guard on it.
  it('keeps the operator note out of the audit trail', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'manager@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('manager@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'under_review',
        note: 'Consumer called to say the replacement arrived and asked us to close the file.',
      }),
    });

    expect(response.status).toBe(204);
    const event = audit.events.find((entry) => entry.action === 'case.status.transition');
    expect(event?.metadata.nextStatus).toBe('under_review');
    expect(event?.metadata).not.toHaveProperty('note');
  });

  // Case escalations are a compliance act, so they are guarded by `review.close` —
  // which MANAGER deliberately does not hold. These two cases pin both halves: the
  // role that may, and the role that may not.
  it('lets compliance open a case escalation, and records the category', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'compliance@x.com',
      displayName: 'Compliance',
      role: 'COMPLIANCE',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/escalations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'legal',
        reason: 'Counsel asked for the file to be held while they review it.',
      }),
    });

    expect(response.status).toBe(201);
    const opened = audit.events.find((event) => event.action === 'case.escalation.open');
    expect(opened?.resourceId).toBe('KOI-7N4Q-A91M2X6P');
    // The category, not the reason: an escalation reason can name counsel, a regulator
    // or a journalist, and the audit trail is readable by every internal role.
    expect(opened?.metadata).toEqual({ category: 'legal' });
  });

  it('refuses an escalation category it does not have, and records nothing', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'compliance@x.com',
      displayName: 'Compliance',
      role: 'COMPLIANCE',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const response = await app.request('/admin/cases/KOI-7N4Q-A91M2X6P/escalations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      // The enum is the vocabulary: 'Injury' is not one of the categories, and a near-miss
      // must be refused rather than stored as something it resembles.
      body: JSON.stringify({ category: 'Injury', reason: 'Looks like an injury escalation.' }),
    });

    expect(response.status).toBe(422);
    expect(audit.events.filter((event) => event.action === 'case.escalation.open')).toHaveLength(0);
  });

  // The review decision route closed its legacy-key window: the reviewer of
  // record is the session principal, never a body assertion. These two pin the
  // role split on the route itself.
  it('lets a compliance session close a review, recording the session as reviewer', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    const created = await staff.createStaffUser({
      email: 'compliance@x.com',
      displayName: 'Compliance',
      role: 'COMPLIANCE',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@x.com', 'password1234'))!.token;
    let reviewerId: string | undefined;
    const admin = {
      ...makeAdminFake(),
      closeReportabilityReview: (_reviewId: string, input: { reviewerId: string }) => {
        reviewerId = input.reviewerId;
        return Promise.resolve();
      },
    };
    const app = appWith({ admin, staff, audit });

    const response = await app.request(
      '/admin/reportability-reviews/00000000-0000-4000-8000-000000000001/close',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        // A body reviewerId is caller-supplied text; the route must not read it.
        body: JSON.stringify({
          outcome: 'documented_non_reportable',
          reviewerId: '00000000-0000-4000-8000-0000000000ff',
          rationale: 'Reviewed against the reporting criteria; not reportable.',
        }),
      },
    );

    expect(response.status).toBe(204);
    expect(reviewerId).toBe(created.id);
    const closed = audit.events.find((event) => event.action === 'review.close');
    expect(closed?.actorUserId).toBe(created.id);
  });

  it('refuses an outcome that is not one of the two decisions', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'compliance@x.com',
      displayName: 'Compliance',
      role: 'COMPLIANCE',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@x.com', 'password1234'))!.token;
    const admin = makeAdminFake();
    const app = appWith({ admin, staff, audit });

    // 'Reportable' is not a decision this endpoint records, and it used to fall
    // through to 'filed' — a safety review recorded as filed with no intent to
    // file. The outcome check runs after the guard, so this also proves a valid
    // session is not enough: the body has to say one of the two decisions.
    const response = await app.request(
      '/admin/reportability-reviews/00000000-0000-4000-8000-000000000001/close',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outcome: 'Reportable',
          rationale: 'Verified the incident report and filed with CPSC.',
          cpscReference: 'CPSC-2026-001',
        }),
      },
    );

    expect(response.status).toBe(422);
    expect(
      audit.events.filter(
        (event) => event.action === 'review.close' && event.outcome === 'success',
      ),
    ).toHaveLength(0);
  });

  it('refuses a manager session on the review decision route', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'manager@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('manager@x.com', 'password1234'))!.token;
    const admin = makeAdminFake();
    const app = appWith({ admin, staff, audit });

    const response = await app.request(
      '/admin/reportability-reviews/00000000-0000-4000-8000-000000000001/close',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outcome: 'documented_non_reportable',
          rationale: 'A manager must not be able to sign off a safety decision.',
        }),
      },
    );

    expect(response.status).toBe(403);
    // The refusal itself is audited (action = the permission, outcome denied);
    // no *successful* review decision may exist.
    const decisions = audit.events.filter(
      (event) => event.action === 'review.close' && event.outcome === 'success',
    );
    expect(decisions).toHaveLength(0);
    const refused = audit.events.find(
      (event) => event.action === 'review.close' && event.outcome === 'denied',
    );
    expect(refused?.reasonCode).toBe('insufficient_role');
  });

  it('refuses every disposal route for a role that holds none of its permissions', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    await staff.createStaffUser({
      email: 'manager@x.com',
      displayName: 'Manager',
      role: 'MANAGER',
      password: 'password1234',
    });
    const token = (await staff.login('manager@x.com', 'password1234'))!.token;
    const app = appWith({ admin: makeAdminFake(), staff, audit });

    const taskId = '11111111-1111-4111-8111-111111111111';
    const productId = '22222222-2222-4222-8222-222222222222';
    const batchId = '33333333-3333-4333-8333-333333333333';
    const versionId = '44444444-4444-4444-8444-444444444444';

    const routes: Array<[string, string]> = [
      ['GET', '/admin/disposal-tasks'],
      ['GET', `/admin/disposal-tasks/${taskId}`],
      ['POST', `/admin/disposal-tasks/${taskId}/products/${productId}/confirm`],
      ['POST', `/admin/disposal-tasks/${taskId}/eligibility`],
      ['POST', `/admin/disposal-batches/${batchId}/review`],
      ['POST', `/admin/disposal-tasks/${taskId}/authorization`],
      ['POST', `/admin/disposal-tasks/${taskId}/authorization/revoke`],
      ['POST', `/admin/disposal-tasks/${taskId}/hold`],
      ['POST', `/admin/disposal-tasks/${taskId}/hold/release`],
      ['GET', '/admin/disposal-instructions'],
      ['POST', '/admin/disposal-instructions'],
      ['POST', `/admin/disposal-instructions/${versionId}/approvals`],
      ['POST', `/admin/disposal-instructions/${versionId}/publish`],
      ['POST', `/admin/disposal-instructions/${versionId}/withdraw`],
    ];

    for (const [method, path] of routes) {
      const response = await app.request(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
      });
      expect(`${method} ${path} → ${response.status}`).toBe(`${method} ${path} → 403`);
    }

    // One denied row per attempt: a refusal leaves a trail, it is not invisible.
    const denials = audit.events.filter((event) => event.outcome === 'denied');
    expect(denials).toHaveLength(routes.length);
    expect(denials.every((event) => event.actorRole === 'MANAGER')).toBe(true);
  });

  // D24: a disposal decision is attributable. Placing a hold is the smallest
  // action that writes a row, so it is the clearest place to see the trail.
  it('records who placed a disposal hold, and against which task', async () => {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    const compliance = await staff.createStaffUser({
      email: 'compliance@x.com',
      displayName: 'Compliance',
      role: 'COMPLIANCE',
      password: 'password1234',
    });
    const token = (await staff.login('compliance@x.com', 'password1234'))!.token;
    const placement = { taskId: '', reason: '', actor: '' };
    const disposal: DisposalService = {
      ...makeDisposalFake(),
      // Everything else still refuses loudly; only the method under test is wired.
      placeHold: (input) => {
        placement.taskId = input.taskId;
        placement.reason = input.reason;
        placement.actor = input.actorStaffUserId ?? '';
        return Promise.resolve();
      },
    };
    const app = appWith({ admin: makeAdminFake(), staff, audit, disposal });

    const taskId = '11111111-1111-4111-8111-111111111111';
    const response = await app.request(`/admin/disposal-tasks/${taskId}/hold`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'compliance_investigation',
        note: 'Holding while a related report is reviewed.',
      }),
    });

    expect(response.status).toBe(204);
    expect(placement).toEqual({
      taskId,
      reason: 'compliance_investigation',
      actor: compliance.id,
    });

    const recorded = audit.events.filter((event) => event.resourceType === 'disposal');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.action).toBe('disposal.hold.place');
    expect(recorded[0]!.resourceId).toBe(taskId);
    expect(recorded[0]!.actorUserId).toBe(compliance.id);
    expect(recorded[0]!.actorRole).toBe('COMPLIANCE');
    expect(recorded[0]!.outcome).toBe('success');
  });
});

describe('Owner-managed configurable access', () => {
  async function fixture(refundExportsEnabled = false) {
    const staff = makeStaffFake();
    const audit = makeAuditFake();
    let policy: AccessPolicySnapshot = { ...defaultAccessPolicy(), revision: 1 };
    staff.getAccessPolicy = () => Promise.resolve(structuredClone(policy));
    staff.updateAccessPolicy = (next, revision) => {
      if (revision !== policy.revision)
        return Promise.reject(new ClaimConflictError('Reload before saving.'));
      policy = { ...next, revision: revision + 1 };
      return Promise.resolve(structuredClone(policy));
    };
    const resolve = staff.resolveSession.bind(staff);
    staff.resolveSession = async (token) => {
      const session = await resolve(token);
      if (!session) return null;
      const isOwner = session.email === OWNER_EMAIL;
      const user = staff.users.get(session.userId);
      return {
        ...session,
        accessRoleIds: user?.accessRoleIds ?? null,
        isOwner,
        permissions: effectivePermissions(policy, session.role, isOwner, user?.accessRoleIds),
      };
    };
    for (const [email, role] of [
      [OWNER_EMAIL, 'ADMIN'],
      ['other-admin@example.com', 'ADMIN'],
      ['worker@example.com', 'MANAGER'],
    ] as const) {
      await staff.createStaffUser({ email, role, displayName: email, password: 'password1234' });
    }
    const headers = async (email: string) => ({
      Authorization: `Bearer ${(await staff.login(email, 'password1234'))!.token}`,
      'Content-Type': 'application/json',
    });
    return {
      app: appWith({ staff, audit, admin: makeAdminFake(), refundExportsEnabled }),
      staff,
      audit,
      headers,
    };
  }

  it('allows an export-only custom role to read runtime configuration without queue access', async () => {
    const { app, staff, headers } = await fixture();
    const owner = await headers(OWNER_EMAIL);
    const current = await staff.getAccessPolicy!();
    current.roles.role_finance = { name: 'Finance export only', permissions: ['case.export'] };
    const save = await app.request('/admin/access', {
      method: 'PUT',
      headers: owner,
      body: JSON.stringify(current),
    });
    expect(save.status).toBe(200);
    const worker = [...staff.users.values()].find((user) => user.email === 'worker@example.com')!;
    worker.accessRoleIds = ['role_finance'];
    const session = await headers(worker.email);
    const access = await app.request('/admin/access', { headers: session });
    expect(access.status).toBe(200);
    expect(await access.json()).toMatchObject({
      permissions: ['case.export'],
      operationalConfig: { refundExportCreationEnabled: false },
    });
    expect((await app.request('/admin/cases', { headers: session })).status).toBe(403);
  });

  it('exposes uncached read-only runtime configuration independently of permission edits', async () => {
    const { app, staff, headers } = await fixture();
    const owner = await headers(OWNER_EMAIL);
    const response = await app.request('/admin/access', { headers: owner });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const snapshot = (await response.json()) as AccessPolicySnapshot & {
      operationalConfig: { refundExportCreationEnabled: boolean };
    };
    expect(snapshot.operationalConfig.refundExportCreationEnabled).toBe(false);
    const save = await app.request('/admin/access', {
      method: 'PUT',
      headers: owner,
      body: JSON.stringify({
        ...snapshot,
        operationalConfig: { refundExportCreationEnabled: true },
      }),
    });
    expect(save.headers.get('cache-control')).toBe('no-store');
    expect(await save.json()).toMatchObject({
      operationalConfig: { refundExportCreationEnabled: false },
    });
    expect(await staff.getAccessPolicy!()).not.toHaveProperty('operationalConfig');
    expect(
      (await app.request('/admin/access', { headers: { Authorization: `Bearer ${ADMIN_KEY}` } }))
        .status,
    ).not.toBe(200);
    const enabled = await fixture(true);
    expect(
      await (
        await enabled.app.request('/admin/access', { headers: await enabled.headers(OWNER_EMAIL) })
      ).json(),
    ).toMatchObject({ operationalConfig: { refundExportCreationEnabled: true } });
  });

  it('changes actual authorization for an already-issued session and retains the Owner access', async () => {
    const { app, headers } = await fixture();
    const owner = await headers(OWNER_EMAIL);
    const worker = await headers('worker@example.com');
    const otherAdmin = await headers('other-admin@example.com');
    expect((await app.request('/admin/cases', { headers: worker })).status).toBe(200);
    const policy = (await (
      await app.request('/admin/access', { headers: owner })
    ).json()) as AccessPolicySnapshot;
    policy.roles.MANAGER.permissions = [];
    policy.roles.ADMIN.permissions = [];
    policy.roles.MANAGER.name = '客服专员';
    policy.permissionNames['case.assign'] = '分配工单';
    const saved = await app.request('/admin/access', {
      method: 'PUT',
      headers: owner,
      body: JSON.stringify(policy),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      revision: 2,
      permissionNames: { 'case.assign': '分配工单' },
    });
    expect((await app.request('/admin/cases', { headers: worker })).status).toBe(403);
    expect((await app.request('/admin/cases', { headers: otherAdmin })).status).toBe(403);
    expect((await app.request('/admin/cases', { headers: owner })).status).toBe(200);
  });

  it('rejects policy edits by a non-Owner ADMIN and by the legacy shared key', async () => {
    const { app, headers, audit } = await fixture();
    const policy = { ...defaultAccessPolicy(), revision: 1 };
    expect(
      (await app.request('/admin/cases', { headers: { Authorization: `Bearer ${ADMIN_KEY}` } }))
        .status,
    ).toBe(401);
    expect(
      (
        await app.request('/admin/access', {
          method: 'PUT',
          headers: await headers('other-admin@example.com'),
          body: JSON.stringify(policy),
        })
      ).status,
    ).toBe(403);
    expect(audit.events).toContainEqual(
      expect.objectContaining({ action: 'access.policy.update', outcome: 'denied' }),
    );
    expect(
      (
        await app.request('/admin/access', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ADMIN_KEY}` },
          body: JSON.stringify(policy),
        })
      ).status,
    ).toBe(401);
  });

  it('rejects invalid identifiers, blank names, missing names, and stale concurrent saves', async () => {
    const { app, headers } = await fixture();
    const owner = await headers(OWNER_EMAIL);
    const put = (body: unknown) =>
      app.request('/admin/access', { method: 'PUT', headers: owner, body: JSON.stringify(body) });
    const policy = { ...defaultAccessPolicy(), revision: 1 };
    expect(
      (await put({ ...policy, permissionNames: { ...policy.permissionNames, unknown: 'Test' } }))
        .status,
    ).toBe(422);
    expect(
      accessPolicySchema.safeParse({ ...defaultAccessPolicy(), permissionNames: {} }).success,
    ).toBe(false);
    const blank = structuredClone(policy);
    blank.permissionNames['case.assign'] = '   ';
    expect((await put(blank)).status).toBe(422);
    const invalid = structuredClone(policy);
    invalid.roles.MANAGER.permissions.push('unknown' as never);
    expect((await put(invalid)).status).toBe(422);
    expect((await put(policy)).status).toBe(200);
    expect((await put(policy)).status).toBe(409);
  });

  it('records before/after names and grants when updating the policy', async () => {
    const { app, headers, audit } = await fixture();
    const policy = { ...defaultAccessPolicy(), revision: 1 };
    policy.roles.MANAGER.permissions = ['case.queue.read'];
    policy.permissionNames['case.assign'] = '分配工单';
    await app.request('/admin/access', {
      method: 'PUT',
      headers: await headers(OWNER_EMAIL),
      body: JSON.stringify(policy),
    });
    expect(audit.events).toContainEqual(
      expect.objectContaining({
        action: 'access.role.update',
        resourceId: 'MANAGER',
        metadata: expect.objectContaining({ afterPermissions: ['case.queue.read'] }) as Record<
          string,
          unknown
        >,
      }),
    );
    expect(audit.events).toContainEqual(
      expect.objectContaining({
        action: 'access.permission.rename',
        resourceId: 'case.assign',
        metadata: { beforeName: 'Assign cases', afterName: '分配工单' },
      }),
    );
  });

  it('prevents delegated staff management from granting a stronger role or creating the reserved Owner', async () => {
    const { app, headers } = await fixture();
    const policy = { ...defaultAccessPolicy(), revision: 1 };
    policy.roles.MANAGER.permissions = ['staff.manage'];
    await app.request('/admin/access', {
      method: 'PUT',
      headers: await headers(OWNER_EMAIL),
      body: JSON.stringify(policy),
    });
    const worker = await headers('worker@example.com');
    expect(
      (
        await app.request('/admin/staff', {
          method: 'POST',
          headers: worker,
          body: JSON.stringify({
            email: 'new@example.com',
            displayName: 'New',
            role: 'ADMIN',
            password: 'password1234',
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/admin/staff', {
          method: 'POST',
          headers: worker,
          body: JSON.stringify({
            email: OWNER_EMAIL,
            displayName: 'Owner',
            role: 'ADMIN',
            password: 'password1234',
          }),
        })
      ).status,
    ).toBe(422);
  });
  it('creates a custom role, assigns it to a user, and authorizes its actual capabilities', async () => {
    const { app, staff, headers, audit } = await fixture();
    const owner = await headers(OWNER_EMAIL);
    const policy = { ...defaultAccessPolicy(), revision: 1 };
    policy.roles.role_support = {
      name: 'Support specialist',
      description: 'Reads recall cases',
      permissions: ['case.queue.read'],
    };
    const saved = await app.request('/admin/access', {
      method: 'PUT',
      headers: owner,
      body: JSON.stringify(policy),
    });
    expect(saved.status).toBe(200);
    expect(audit.events).toContainEqual(
      expect.objectContaining({ action: 'access.role.create', resourceId: 'role_support' }),
    );
    const worker = [...staff.users.values()].find((user) => user.email === 'worker@example.com')!;
    const assigned = await app.request(`/admin/staff/${worker.id}`, {
      method: 'PATCH',
      headers: owner,
      body: JSON.stringify({ accessRoleIds: ['role_support'] }),
    });
    expect(assigned.status).toBe(200);
    const session = await headers(worker.email);
    expect((await app.request('/admin/cases', { headers: session })).status).toBe(200);
    expect((await app.request('/admin/staff', { headers: session })).status).toBe(403);
    const invalid = await app.request(`/admin/staff/${worker.id}`, {
      method: 'PATCH',
      headers: owner,
      body: JSON.stringify({ accessRoleIds: ['role_missing'] }),
    });
    expect(invalid.status).toBe(422);
    expect((await app.request('/admin/access', { headers: session })).status).toBe(200);
    await app.request(`/admin/staff/${worker.id}`, {
      method: 'PATCH',
      headers: owner,
      body: JSON.stringify({ accessRoleIds: [] }),
    });
    expect((await app.request('/admin/cases', { headers: session })).status).toBe(403);
  });
});

describe('refund export failure confidentiality', () => {
  it('returns a generic problem and request id for unexpected service failures', async () => {
    const staff = makeStaffFake(),
      audit = makeAuditFake();
    await staff.createStaffUser({
      email: OWNER_EMAIL,
      displayName: 'Owner',
      role: 'ADMIN',
      password: 'password1234',
    });
    const token = (await staff.login(OWNER_EMAIL, 'password1234'))!.token;
    const service = {
      export: () => Promise.reject(new Error('private connection details')),
    } as unknown as NonNullable<ApplicationRegistry['services']['refundExports']>;
    const app = appWith({ staff, audit, admin: makeAdminFake(), refundExports: service });
    const r = await app.request('/admin/refund-exports', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Request-Id': 'export-failure-regression',
      },
      body: JSON.stringify({ purpose: 'Isolated test' }),
    });
    const body = (await r.json()) as { detail: string; requestId: string };
    expect(r.status).toBe(500);
    expect(body.detail).not.toContain('private');
    expect(body.requestId).toBe('export-failure-regression');
    expect(r.headers.get('content-type')).toContain('application/problem+json');
  });
});
