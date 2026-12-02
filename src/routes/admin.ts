import type { OpenAPIHono } from '@hono/zod-openapi';
import { registerTranslationRoutes } from './translations.js';
import type { Context } from 'hono';

import type { ApplicationRegistry } from '../composition.js';
import {
  REASON_REQUIRED_STATUSES,
  transitionReasonRequiredMessage,
} from '../modules/communications/case-status-emails.js';
import type { AuditService } from '../modules/staff/audit-service.js';
import type { CampaignApproval } from '../modules/campaigns/service.js';
import {
  accessPolicySchema,
  accessRoleIdsSchema,
  effectivePermissions,
  OWNER_EMAIL,
} from '../modules/staff/access-policy.js';
import { STAFF_ROLES } from '../modules/staff/permissions.js';
import type { StaffRole } from '../modules/staff/permissions.js';
import type { StaffPrincipal, StaffService } from '../modules/staff/service.js';
import type { SensitiveDataCryptoPort } from '../platform/crypto/port.js';
import type { AppEnv } from '../middleware/request-context.js';
import { requestIpHash, requestUserAgentHash } from '../middleware/staff-auth.js';
import { createStaffAuthMiddleware } from '../middleware/staff-auth.js';
import { HttpProblemError, NotImplementedServiceError, problemType } from '../shared/errors.js';
import { CASE_ESCALATION_CATEGORIES } from '../modules/admin/service.js';
import {
  requireAdminTransactions,
  principalHasPermission,
  requireAuditService,
  requirePermission,
  unauthorized,
} from './admin-guard.js';

/**
 * ADR-0004: the B-end (internal-operations) surface. M2 dual-mode: a request
 * is accepted when it carries either a valid staff session token OR the legacy
 * `ADMIN_API_KEY` shared secret. The staff-auth middleware resolves either
 * path to a `principal` on the context; routes then enforce permissions.
 *
 * New endpoints (case detail, assign, status, sessions, staff mgmt, audit)
 * require a real staff session and do NOT accept the legacy key 鈥?they are
 * net-new and have no backward-compat obligation.
 */

export interface AdminRouteDeps {
  adminApiKey?: string | undefined;
  staffService?: StaffService | undefined;
  auditService?: AuditService | undefined;
  crypto: SensitiveDataCryptoPort;
}

/* Permission guards, the audit lookup and the transaction runner live in
 * ./admin-guard.ts so every admin route module shares one implementation. */
const json = (context: Context<AppEnv>, status: number, body: unknown) =>
  context.json(body, status as never);

/** Parses a JSON request body as a typed record (defaults to {} on parse error). */
async function bodyRecord(context: Context<AppEnv>): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await context.req.json();
  } catch {
    return {};
  }
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const STAFF_USER_STATUSES = ['active', 'disabled'] as const;
const CASE_STATUSES = [
  'submitted',
  'escalated',
  'triage',
  'under_review',
  'need_info',
  'approved',
  'rejected',
  'duplicate',
  'withdrawn',
  'closure_review',
  'closed',
] as const;

function isStaffRole(value: string | undefined): value is StaffRole {
  return value !== undefined && STAFF_ROLES.includes(value as StaffRole);
}

function isStaffUserStatus(value: string | undefined): value is 'active' | 'disabled' {
  return value !== undefined && STAFF_USER_STATUSES.includes(value as 'active' | 'disabled');
}

function validationError(context: Context<AppEnv>, detail: string) {
  return json(context, 422, {
    type: problemType('validation-error'),
    title: 'Invalid Request',
    status: 422,
    detail,
    requestId: context.get('requestId'),
  });
}

const CAMPAIGN_APPROVAL_ROLES = ['business', 'legal_compliance', 'cpsc_if_applicable'] as const;

/**
 * Validates the sign-off list for a publish. Returns null on anything malformed
 * so the route can reject it before the publish gate runs.
 *
 * Repeated roles are rejected deliberately: the gate's role check is set-based,
 * so a duplicated `business` entry would pass there while reading like two
 * independent sign-offs in the stored record.
 *
 * Note this validates shape, not authenticity — `approvedBy` is a name the
 * caller supplies. See the caveat on the publish route.
 *
 * Exported so the validation branches are unit-testable without an HTTP round
 * trip, the same way `validateRequiredApprovals` is.
 */
export function parseCampaignApprovals(raw: unknown): CampaignApproval[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const approvals: CampaignApproval[] = [];
  const seenRoles = new Set<string>();

  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return null;
    const record = entry as Record<string, unknown>;
    const role = record.role;
    const approvedBy = record.approvedBy;
    const approvedAt = record.approvedAt;

    if (
      typeof role !== 'string' ||
      !CAMPAIGN_APPROVAL_ROLES.includes(role as (typeof CAMPAIGN_APPROVAL_ROLES)[number]) ||
      seenRoles.has(role)
    ) {
      return null;
    }
    if (
      typeof approvedBy !== 'string' ||
      approvedBy.trim().length === 0 ||
      approvedBy.length > 200
    ) {
      return null;
    }
    if (
      approvedAt !== undefined &&
      (typeof approvedAt !== 'string' || Number.isNaN(Date.parse(approvedAt)))
    ) {
      return null;
    }

    seenRoles.add(role);
    approvals.push({
      role: role as CampaignApproval['role'],
      approvedBy: approvedBy.trim(),
      // When omitted, the sign-off is recorded as observed at publish time
      // rather than inventing an earlier time the caller never asserted.
      approvedAt: approvedAt ?? new Date().toISOString(),
    });
  }

  return approvals;
}

export function registerAdminRoutes(
  app: OpenAPIHono<AppEnv>,
  registry: ApplicationRegistry,
  deps: AdminRouteDeps,
) {
  async function canManageStaffTarget(actor: StaffPrincipal, userId: string) {
    const staff = registry.services.staff;
    if (actor.isOwner || !staff?.getAccessPolicy) return true;
    const [policy, users] = await Promise.all([staff.getAccessPolicy(), staff.listStaff()]);
    const target = users.find((user) => user.id === userId);
    return (
      !target ||
      (!target.isOwner &&
        effectivePermissions(policy, target.role, false, target.accessRoleIds).every((permission) =>
          principalHasPermission(actor, permission),
        ))
    );
  }

  // Resolve the principal on every /admin/* request (staff session or legacy key).
  app.use(
    '/admin/*',
    createStaffAuthMiddleware({
      staffService: deps.staffService,
      crypto: deps.crypto,
      legacyAdminApiKey: deps.adminApiKey,
    }),
  );

  // ---- Sessions (login/logout/refresh) 鈥?net-new, no legacy key ----

  registerTranslationRoutes(app, registry);

  app.post('/admin/sessions', async (context) => {
    const staff = registry.services.staff;
    if (!staff) return json(context, 501, { title: 'Staff service not configured.', status: 501 });
    const body = await bodyRecord(context);
    const email = asString(body.email) ?? '';
    const password = asString(body.password) ?? '';
    const ipHash = await requestIpHash(context, deps.crypto);
    const uaHash = await requestUserAgentHash(context, deps.crypto);
    const result = await staff.login(email, password, {
      ipHash,
      userAgentHash: uaHash,
    });
    if (!result) {
      return unauthorized(context);
    }
    const profile = await staff.getStaffUserByEmail(email);
    return context.json(
      {
        token: result.token,
        sessionId: result.sessionId,
        expiresAt: result.expiresAt,
        staffUserId: profile?.id ?? null,
        displayName: profile?.displayName ?? email,
        avatarDataUrl: profile?.avatarDataUrl ?? null,
        role: profile?.role ?? 'MANAGER',
        isOwner: profile?.isOwner ?? false,
        accessRoleIds: profile?.accessRoleIds ?? null,
        ...(profile && staff.getAccessPolicy
          ? {
              permissions: effectivePermissions(
                await staff.getAccessPolicy(),
                profile.role,
                profile.isOwner ?? false,
                profile.accessRoleIds,
              ),
            }
          : {}),
      },
      201,
    );
  });

  // ---- Update own profile (name, avatar) 鈥?requires valid session ----

  app.patch('/admin/profile', async (context) => {
    const principal = context.get('principal');
    if (!principal) return unauthorized(context);
    if (context.get('legacyAdminKey')) return unauthorized(context);

    const body = await bodyRecord(context);
    const displayName = asString(body.displayName);
    const avatarDataUrl =
      body.avatarDataUrl !== undefined
        ? typeof body.avatarDataUrl === 'string'
          ? body.avatarDataUrl
          : null
        : undefined;

    if (displayName !== undefined && displayName.trim().length === 0) {
      return validationError(context, 'Display name must not be empty.');
    }

    if (avatarDataUrl !== undefined && avatarDataUrl !== null) {
      if (!avatarDataUrl.startsWith('data:image/')) {
        return validationError(context, 'Avatar must be a data:image/... URL.');
      }
      if (avatarDataUrl.length > 800_000) {
        return validationError(context, 'Avatar image must be under 512 KiB.');
      }
    }

    const updated = await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      const user = await staff.updateStaffUser(principal.userId, {
        ...(displayName !== undefined ? { displayName: displayName.trim() } : {}),
        ...(avatarDataUrl !== undefined ? { avatarDataUrl } : {}),
      });
      await audit.record({
        actorUserId: principal.userId,
        actorRole: principal.role,
        action: 'staff.update_profile',
        resourceType: 'staff',
        resourceId: principal.userId,
        outcome: 'success',
      });
      return user;
    });

    return context.json(
      {
        displayName: updated.displayName,
        avatarDataUrl: updated.avatarDataUrl,
      },
      200,
    );
  });

  // ---- Self-service password change (valid session, staff.change_password audit) ----

  app.post('/admin/profile/password', async (context) => {
    const principal = context.get('principal');
    if (!principal) return unauthorized(context);
    if (context.get('legacyAdminKey')) {
      return unauthorized(context);
    }
    const body = await bodyRecord(context);
    const currentPassword = asString(body.currentPassword) ?? '';
    const newPassword = asString(body.newPassword) ?? '';
    if (!currentPassword || !newPassword) {
      return validationError(context, 'currentPassword and newPassword are required.');
    }
    await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      await staff.changePassword({
        userId: principal.userId,
        currentPassword,
        newPassword,
        keepSessionId: principal.sessionId,
      });
      await audit.record({
        actorUserId: principal.userId,
        actorRole: principal.role,
        action: 'staff.change_password',
        resourceType: 'staff',
        resourceId: principal.userId,
        outcome: 'success',
      });
    });
    return context.body(null, 204);
  });

  app.delete('/admin/sessions', async (context) => {
    const principal = context.get('principal');
    if (!principal) return unauthorized(context);
    if (context.get('legacyAdminKey')) {
      return unauthorized(context);
    }
    await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      await staff.revokeSession(principal.sessionId);
      await audit.record({
        actorUserId: principal.userId,
        actorRole: principal.role,
        action: 'session.revoke',
        resourceType: 'session',
        resourceId: principal.sessionId,
        outcome: 'success',
      });
    });
    return context.body(null, 204);
  });

  app.post('/admin/sessions/refresh', async (context) => {
    const principal = context.get('principal');
    if (!principal) return unauthorized(context);
    if (context.get('legacyAdminKey')) {
      return unauthorized(context);
    }
    const refreshed = await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      const session = await staff.refreshSession(principal.sessionId);
      if (!session) return null;
      await audit.record({
        actorUserId: principal.userId,
        actorRole: principal.role,
        action: 'session.refresh',
        resourceType: 'session',
        resourceId: principal.sessionId,
        outcome: 'success',
      });
      return session;
    });
    if (!refreshed) return unauthorized(context);
    // The middleware already resolved the current active staff principal. Do
    // not perform another DB lookup after rotating the token: if that lookup
    // failed, the client would retain the old (now invalid) token despite a
    // successful rotation.
    return context.json(
      {
        token: refreshed.token,
        sessionId: refreshed.sessionId,
        expiresAt: refreshed.expiresAt,
        staffUserId: principal.userId,
        displayName: principal.displayName,
        role: principal.role,
        isOwner: principal.isOwner ?? false,
        accessRoleIds: principal.accessRoleIds ?? null,
        permissions: principal.permissions ?? [],
      },
      200,
    );
  });

  // Every session can read its current capabilities; policy changes require the Owner.
  app.get('/admin/access', async (context) => {
    const principal = context.get('principal');
    if (!principal || context.get('legacyAdminKey')) return unauthorized(context);
    const staff = registry.services.staff;
    if (!staff?.getAccessPolicy) throw new NotImplementedServiceError('Access policy');
    const policy = await staff.getAccessPolicy();
    context.header('Cache-Control', 'no-store');
    return context.json({
      operationalConfig: registry.operationalConfig ?? { refundExportCreationEnabled: false },
      ...policy,
      isOwner: principal.isOwner ?? false,
      permissions: effectivePermissions(
        policy,
        principal.role,
        principal.isOwner ?? false,
        principal.accessRoleIds,
      ),
    });
  });

  app.put('/admin/access', async (context) => {
    context.header('Cache-Control', 'no-store');
    const principal = context.get('principal');
    if (!principal || context.get('legacyAdminKey')) return unauthorized(context);
    if (!principal.isOwner) {
      await requireAuditService(registry).record({
        actorUserId: principal.userId,
        actorRole: principal.role,
        action: 'access.policy.update',
        resourceType: 'permission',
        outcome: 'denied',
        reasonCode: 'owner_required',
      });
      return json(context, 403, {
        title: 'Forbidden',
        status: 403,
        detail: 'Only the Owner can configure access.',
      });
    }
    const body = await bodyRecord(context);
    const parsed = accessPolicySchema.safeParse({
      roles: body.roles,
      permissionNames: body.permissionNames,
    });
    if (!parsed.success || !Number.isSafeInteger(body.revision) || Number(body.revision) < 1) {
      return validationError(
        context,
        'Supply all role policies, known permission names, and a positive revision.',
      );
    }
    const result = await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      if (!staff.getAccessPolicy || !staff.updateAccessPolicy)
        throw new NotImplementedServiceError('Access policy');
      const before = await staff.getAccessPolicy();
      const updated = await staff.updateAccessPolicy(parsed.data, Number(body.revision));
      // Keep each before/after value in a separate bounded audit field.
      for (const role of new Set([...Object.keys(before.roles), ...Object.keys(updated.roles)])) {
        if (JSON.stringify(before.roles[role]) !== JSON.stringify(updated.roles[role])) {
          await audit.record({
            actorUserId: principal.userId,
            actorRole: principal.role,
            action: !before.roles[role]
              ? 'access.role.create'
              : !updated.roles[role]
                ? 'access.role.delete'
                : 'access.role.update',
            resourceType: 'permission',
            resourceId: role,
            outcome: 'success',
            metadata: {
              role,
              beforeName: before.roles[role]?.name ?? null,
              beforeDescription: before.roles[role]?.description ?? null,
              afterName: updated.roles[role]?.name ?? null,
              afterDescription: updated.roles[role]?.description ?? null,
              beforePermissions: before.roles[role]?.permissions ?? [],
              afterPermissions: updated.roles[role]?.permissions ?? [],
            },
          });
        }
      }
      for (const key of Object.keys(updated.permissionNames) as Array<
        keyof typeof updated.permissionNames
      >) {
        if (before.permissionNames[key] !== updated.permissionNames[key]) {
          await audit.record({
            actorUserId: principal.userId,
            actorRole: principal.role,
            action: 'access.permission.rename',
            resourceType: 'permission',
            resourceId: key,
            outcome: 'success',
            metadata: {
              beforeName: before.permissionNames[key],
              afterName: updated.permissionNames[key],
            },
          });
        }
      }
      return updated;
    });
    return context.json({
      ...result,
      isOwner: true,
      operationalConfig: registry.operationalConfig ?? { refundExportCreationEnabled: false },
      permissions: effectivePermissions(result, principal.role, true),
    });
  });

  // ---- Staff management (staff.read for listing; staff.manage for mutations) ----

  app.get('/admin/staff', async (context) => {
    const guard = await requirePermission(context, registry, 'staff.read');
    if (guard instanceof Response) return guard;
    const staff = registry.services.staff;
    if (!staff) return json(context, 501, { title: 'Staff service not configured.', status: 501 });
    const users = await staff.listStaff();
    return context.json({ staff: users }, 200);
  });

  app.post('/admin/staff', async (context) => {
    const guard = await requirePermission(context, registry, 'staff.manage');
    if (guard instanceof Response) return guard;
    const body = await bodyRecord(context);
    const email = asString(body.email);
    const password = asString(body.password);
    const displayName = asString(body.displayName);
    const role = asString(body.role) ?? (body.accessRoleIds !== undefined ? 'MANAGER' : undefined);
    const roleIdsResult =
      body.accessRoleIds !== undefined ? accessRoleIdsSchema.safeParse(body.accessRoleIds) : null;
    if (roleIdsResult && !roleIdsResult.success)
      return validationError(
        context,
        'accessRoleIds must contain at most 20 unique role identifiers.',
      );
    const accessRoleIds = roleIdsResult?.success ? roleIdsResult.data : undefined;

    if (!email || !password || !displayName || !role) {
      return validationError(context, 'email, displayName, role, and password are required.');
    }
    if (!isStaffRole(role)) return validationError(context, 'role is invalid.');
    if (email.trim().toLowerCase() === OWNER_EMAIL)
      return validationError(
        context,
        'The reserved Owner account must be provisioned with staff:bootstrap.',
      );
    if (password.length < 12 || password.length > 1024) {
      return validationError(context, 'password must contain between 12 and 1024 characters.');
    }
    if (registry.services.staff?.getAccessPolicy) {
      const policy = await registry.services.staff.getAccessPolicy();
      if (accessRoleIds?.some((id) => !Object.hasOwn(policy.roles, id)))
        return validationError(context, 'One or more selected roles no longer exist.');
      if (
        !guard.isOwner &&
        role &&
        effectivePermissions(policy, role, false, accessRoleIds).some(
          (permission) => !principalHasPermission(guard, permission),
        )
      ) {
        return json(context, 403, {
          title: 'Forbidden',
          status: 403,
          detail: 'You cannot grant permissions you do not hold.',
        });
      }
    }
    const created = await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      const user = await staff.createStaffUser({
        email,
        displayName,
        role,
        password,
        ...(accessRoleIds !== undefined ? { accessRoleIds } : {}),
      });
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'staff.create',
        resourceType: 'user',
        resourceId: user.id,
        outcome: 'success',
      });
      return user;
    });
    return context.json({ staff: created }, 201);
  });

  app.patch('/admin/staff/:id', async (context) => {
    const guard = await requirePermission(context, registry, 'staff.manage');
    if (guard instanceof Response) return guard;
    const userId = context.req.param('id');
    const body = await bodyRecord(context);
    const role = asString(body.role);
    const roleIdsResult =
      body.accessRoleIds !== undefined ? accessRoleIdsSchema.safeParse(body.accessRoleIds) : null;
    if (roleIdsResult && !roleIdsResult.success)
      return validationError(
        context,
        'accessRoleIds must contain at most 20 unique role identifiers.',
      );
    const accessRoleIds = roleIdsResult?.success ? roleIdsResult.data : undefined;

    const status = asString(body.status);
    const displayName = asString(body.displayName);
    if (role !== undefined && !isStaffRole(role)) {
      return validationError(context, 'role is invalid.');
    }
    if (status !== undefined && !isStaffUserStatus(status)) {
      return validationError(context, 'status is invalid.');
    }
    if (
      role === undefined &&
      accessRoleIds === undefined &&
      status === undefined &&
      displayName === undefined
    ) {
      return validationError(context, 'At least one staff field must be supplied.');
    }
    if (registry.services.staff?.getAccessPolicy) {
      const policy = await registry.services.staff.getAccessPolicy();
      const target = (await registry.services.staff.listStaff()).find((user) => user.id === userId);
      if (accessRoleIds?.some((id) => !Object.hasOwn(policy.roles, id)))
        return validationError(context, 'One or more selected roles no longer exist.');
      if (
        !guard.isOwner &&
        (target?.isOwner ||
          (target &&
            effectivePermissions(policy, target.role, false, target.accessRoleIds).some(
              (permission) => !principalHasPermission(guard, permission),
            )) ||
          ((role !== undefined || accessRoleIds !== undefined) &&
            effectivePermissions(
              policy,
              role ?? target?.role ?? 'MANAGER',
              false,
              accessRoleIds,
            ).some((permission) => !principalHasPermission(guard, permission))))
      ) {
        return json(context, 403, {
          title: 'Forbidden',
          status: 403,
          detail:
            'You cannot manage a higher-privilege account or grant permissions you do not hold.',
        });
      }
    }
    const updated = await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      const user = await staff.updateStaffUser(userId, {
        ...(role !== undefined ? { role } : {}),
        ...(accessRoleIds !== undefined ? { accessRoleIds } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
      });
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'staff.role.change',
        resourceType: 'user',
        resourceId: userId,
        outcome: 'success',
        metadata: {
          role: user.role,
          status: user.status,
          accessRoleIds: user.accessRoleIds ?? [user.role],
        },
      });
      return user;
    });
    return context.json({ staff: updated }, 200);
  });

  app.delete('/admin/staff/:id', async (context) => {
    const guard = await requirePermission(context, registry, 'staff.manage');
    if (guard instanceof Response) return guard;
    const staffUserId = context.req.param('id');
    if (!(await canManageStaffTarget(guard, staffUserId)))
      return json(context, 403, {
        title: 'Forbidden',
        status: 403,
        detail: 'You cannot manage a higher-privilege account.',
      });
    await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      await staff.deleteStaffUser(staffUserId, guard.userId);
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'staff.delete',
        resourceType: 'user',
        resourceId: staffUserId,
        outcome: 'success',
      });
    });
    return context.body(null, 204);
  });

  app.delete('/admin/sessions/by-user/:id', async (context) => {
    const guard = await requirePermission(context, registry, 'staff.manage');
    if (guard instanceof Response) return guard;
    const userId = context.req.param('id');
    if (!(await canManageStaffTarget(guard, userId)))
      return json(context, 403, {
        title: 'Forbidden',
        status: 403,
        detail: 'You cannot manage a higher-privilege account.',
      });
    await requireAdminTransactions(registry).run(async ({ staff, audit }) => {
      await staff.revokeAllSessions(userId);
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'session.revoke_all',
        resourceType: 'session',
        resourceId: userId,
        outcome: 'success',
      });
    });
    return context.body(null, 204);
  });

  // ---- Case queue + export (M2 dual-mode: legacy key OR staff session) ----

  app.get('/admin/cases', async (context) => {
    const guard = await requirePermission(context, registry, 'case.queue.read', {
      allowLegacy: true,
    });
    if (guard instanceof Response) return guard;
    const queueParam = context.req.query('queue');
    const queue = (
      ['standard', 'manual_review', 'incident', 'need_info', 'decision', 'closure'] as const
    ).includes(
      queueParam as
        'standard' | 'manual_review' | 'incident' | 'need_info' | 'decision' | 'closure',
    )
      ? (queueParam as
          'standard' | 'manual_review' | 'incident' | 'need_info' | 'decision' | 'closure')
      : undefined;
    const status = context.req.query('status') ?? undefined;
    const resolutionType = context.req.query('resolutionType');
    const resolutionStatus = context.req.query('resolutionStatus');
    const incidentParam = context.req.query('incident');
    const incident =
      incidentParam === 'true' ? true : incidentParam === 'false' ? false : undefined;
    const limit = Math.min(Number(context.req.query('limit') ?? 100) || 100, 1000);
    const cursor = context.req.query('cursor') ?? undefined;
    const search = context.req.query('search') ?? undefined;
    const page = await registry.services.admin?.listCases({
      ...(queue ? { queue } : {}),
      ...(status ? { status } : {}),
      ...(resolutionType === 'replacement' || resolutionType === 'refund'
        ? { resolutionType }
        : {}),
      ...(resolutionStatus === 'requested' ||
      resolutionStatus === 'approved' ||
      resolutionStatus === 'externally_completed' ||
      resolutionStatus === 'cancelled'
        ? { resolutionStatus }
        : {}),
      ...(incident !== undefined ? { incident } : {}),
      ...(search ? { search } : {}),
      limit,
      ...(cursor ? { cursor } : {}),
    });
    if (!page) throw new NotImplementedServiceError('Admin service');
    return context.json({ cases: page.cases, total: page.total, nextCursor: page.nextCursor }, 200);
  });

  app.get('/admin/cases/export', async (context) => {
    const guard = await requirePermission(context, registry, 'case.export', { allowLegacy: true });
    if (guard instanceof Response) return guard;
    const cases = await registry.services.admin?.exportCases();
    if (!cases) throw new NotImplementedServiceError('Admin service');
    if (!context.get('legacyAdminKey')) {
      await requireAuditService(registry).record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'case.export',
        resourceType: 'case',
        outcome: 'success',
        metadata: { rowCount: cases.length },
      });
    }
    const csv = [
      'caseReference,status,subtype,incidentFlag,submittedAt',
      ...cases.map((c) =>
        [c.caseReference, c.status, c.subtype, String(c.incidentFlag), c.submittedAt].join(','),
      ),
    ].join('\n');
    return context.body(csv, 200, {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="cases.csv"',
    });
  });

  // ---- Incident operations list (incidents & safety surface) ----

  app.get('/admin/incidents', async (context) => {
    const guard = await requirePermission(context, registry, 'case.queue.read');
    if (guard instanceof Response) return guard;
    const admin = registry.services.admin;
    if (!admin) throw new NotImplementedServiceError('Admin service');
    const search = context.req.query('search') ?? undefined;
    const severity = context.req.query('severity') ?? undefined;
    const reportabilityStatus = context.req.query('reportabilityStatus');
    const limit = Math.min(Number(context.req.query('limit') ?? 100) || 100, 1000);
    const cursor = context.req.query('cursor') ?? undefined;
    const page = await admin.listIncidents({
      ...(search ? { search } : {}),
      ...(severity ? { severity } : {}),
      ...(reportabilityStatus === 'pending' ||
      reportabilityStatus === 'filed' ||
      reportabilityStatus === 'documented_non_reportable'
        ? { reportabilityStatus }
        : {}),
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return context.json(
      { incidents: page.incidents, total: page.total, nextCursor: page.nextCursor },
      200,
    );
  });

  app.get('/admin/incidents/:id', async (context) => {
    const guard = await requirePermission(context, registry, 'case.queue.read');
    if (guard instanceof Response) return guard;
    const admin = registry.services.admin;
    if (!admin) throw new NotImplementedServiceError('Admin service');
    const incidentId = context.req.param('id');
    const detail = await admin.getIncidentDetail(incidentId);
    if (!detail) {
      return json(context, 404, {
        type: problemType('not-found'),
        title: 'Not Found',
        status: 404,
        detail: 'Incident was not found.',
        requestId: context.get('requestId'),
      });
    }
    return context.json(detail, 200);
  });

  // ---- Campaign overview (read-only intake context) ----

  app.get('/admin/campaigns', async (context) => {
    const guard = await requirePermission(context, registry, 'case.queue.read');
    if (guard instanceof Response) return guard;
    const admin = registry.services.admin;
    if (!admin) throw new NotImplementedServiceError('Admin service');
    const campaigns = await admin.listCampaigns();
    return context.json({ campaigns }, 200);
  });

  // ---- Campaign publishing ----

  /**
   * Publishes a draft campaign version, making it the recall notice consumers
   * see. After the version commits, the campaign service asks the web app to
   * expire its cached copy (best-effort — the revalidate window is the
   * backstop), so a corrected notice appears immediately.
   *
   * Caveat worth knowing before relying on this for compliance: the sign-off
   * list is validated for shape only. `approvedBy` is a name the caller
   * supplies, and the same person may appear against both mandatory roles. The
   * publish gate enforces that business and legal_compliance sign-offs are
   * *present*, not that they came from different people. Enforcing separation
   * of duties needs approver identities bound to staff accounts.
   */
  app.post('/admin/campaigns/:slug/publish', async (context) => {
    const guard = await requirePermission(context, registry, 'campaign.publish');
    if (guard instanceof Response) return guard;

    const slug = context.req.param('slug');
    // Bounded to the column width; a slug that does not exist is surfaced by the
    // service as an unprocessable-entity problem rather than a 404, so callers
    // cannot use this route to probe which campaigns exist.
    if (slug.length === 0 || slug.length > 100) {
      return validationError(context, 'A campaign slug of 1-100 characters is required.');
    }

    const body = await bodyRecord(context);
    const versionNumber = Number(body.versionNumber);
    if (!Number.isInteger(versionNumber) || versionNumber < 1) {
      return validationError(context, 'A positive integer versionNumber is required.');
    }

    const approvals = parseCampaignApprovals(body.approvals);
    if (!approvals) {
      return validationError(
        context,
        'approvals must be a non-empty array of { role: business | legal_compliance | cpsc_if_applicable, approvedBy, approvedAt? } with no repeated roles.',
      );
    }

    const result = await registry.services.campaigns.publishVersion({
      campaignSlug: slug,
      versionNumber,
      // Taken from the session, never from the body: the recorded actor must not
      // be settable by the caller.
      publishedBy: guard.userId,
      approvals,
    });

    const audit = requireAuditService(registry);
    await audit.record({
      actorUserId: guard.userId,
      actorRole: guard.role,
      action: 'campaign.publish',
      resourceType: 'campaign',
      resourceId: slug,
      outcome: 'success',
      ipAddressHash: await requestIpHash(context, registry.platform.crypto),
      userAgentHash: await requestUserAgentHash(context, registry.platform.crypto),
    });

    return context.json(
      {
        campaign: {
          slug,
          versionNumber: result.versionNumber,
          publishedAt: result.publishedAt,
        },
      },
      200,
    );
  });

  // ---- Case detail (masked/raw two-tier PII) ----

  app.get('/admin/cases/:caseRef', async (context) => {
    const guard = await requirePermission(context, registry, 'case.detail.read');
    if (guard instanceof Response) return guard;
    const caseRef = context.req.param('caseRef');
    // PII tier must be requested explicitly; masked is the only default so a
    // casual detail read never decrypts consumer data (raw reads are audited).
    const rawPii = context.req.query('pii') ?? 'masked';
    if (rawPii !== 'masked' && rawPii !== 'raw') {
      return validationError(context, 'pii must be either "masked" or "raw".');
    }
    const detail = await registry.services.admin?.getCaseDetail({
      caseReference: caseRef,
      viewerRole: guard.role,
      ...(guard.permissions ? { viewerPermissions: guard.permissions } : {}),
      piiLevel: rawPii,
    });
    if (!detail) {
      return json(context, 404, {
        type: problemType('not-found'),
        title: 'Not Found',
        status: 404,
        detail: 'Case was not found.',
        requestId: context.get('requestId'),
      });
    }
    // Raw PII read: write a pii.view_raw audit event (compliance).
    if (detail.consumer.piiTier === 'raw') {
      await requireAuditService(registry).record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'pii.view_raw',
        resourceType: 'case',
        resourceId: caseRef,
        outcome: 'success',
        reasonCode: 'raw_pii_view',
        metadata: {
          fields: [
            ...Object.keys(detail.consumer).filter((field) => field !== 'piiTier'),
            ...(detail.incident?.narrative !== undefined ? ['incident.narrative'] : []),
          ],
        },
      });
    }
    return context.json({ case: detail }, 200);
  });

  // ---- Evidence file access (image preview / download, audited) ----

  app.get('/admin/cases/:caseRef/documents/:documentId/url', async (context) => {
    const guard = await requirePermission(context, registry, 'case.detail.read');
    if (guard instanceof Response) return guard;
    const caseRef = context.req.param('caseRef');
    const documentId = context.req.param('documentId');
    // document ids are uuids; a malformed id must not hit the DB driver.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentId)) {
      return validationError(context, 'documentId must be a UUID.');
    }
    const admin = registry.services.admin;
    if (!admin?.getDocumentAccess) throw new NotImplementedServiceError('Admin service');
    const access = await admin.getDocumentAccess(caseRef, documentId);
    if (!access) {
      return json(context, 404, {
        type: problemType('not-found'),
        title: 'Not Found',
        status: 404,
        detail: 'Document was not found on this case.',
        requestId: context.get('requestId'),
      });
    }
    await requireAuditService(registry).record({
      actorUserId: guard.userId,
      actorRole: guard.role,
      action: 'document.download',
      resourceType: 'document',
      resourceId: documentId,
      outcome: 'success',
      metadata: { caseReference: caseRef, fileName: access.fileName },
    });
    return context.json(access, 200);
  });

  app.post('/admin/cases/:caseRef/assign', async (context) => {
    const guard = await requirePermission(context, registry, 'case.assign');
    if (guard instanceof Response) return guard;
    const caseRef = context.req.param('caseRef');
    const body = await bodyRecord(context);
    const staffUserId = asString(body.staffUserId) ?? null;
    await requireAdminTransactions(registry).run(async ({ admin, audit }) => {
      await admin.assignCase(caseRef, staffUserId);
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'case.assign',
        resourceType: 'case',
        resourceId: caseRef,
        outcome: 'success',
        metadata: { assignee: staffUserId },
      });
    });
    return context.body(null, 204);
  });

  app.post('/admin/cases/:caseRef/status', async (context) => {
    const guard = await requirePermission(context, registry, 'case.status.transition');
    if (guard instanceof Response) return guard;
    const caseRef = context.req.param('caseRef');
    const body = await bodyRecord(context);
    const nextStatus = asString(body.status);
    if (!nextStatus || !CASE_STATUSES.includes(nextStatus as (typeof CASE_STATUSES)[number])) {
      return json(context, 422, {
        type: problemType('validation-error'),
        title: 'Invalid Request',
        status: 422,
        detail: 'status must be one of the supported case statuses.',
        requestId: context.get('requestId'),
      });
    }
    const note = asString(body.note);
    const trimmedNote = note?.trim();
    // Fast-fail for the reason statuses whose requirement never depends on
    // case state, for every role: forcing bypasses the workflow matrix, not
    // the consumer-notification obligation. The `closed` rule needs the
    // resolution row and is enforced by the service.
    if (
      REASON_REQUIRED_STATUSES.includes(nextStatus) &&
      (!trimmedNote || trimmedNote.length < 10)
    ) {
      return validationError(context, transitionReasonRequiredMessage(nextStatus));
    }
    if (trimmedNote && trimmedNote.length > 2000) {
      return validationError(context, 'The transition note must be at most 2000 characters.');
    }
    await requireAdminTransactions(registry).run(async ({ admin, audit }) => {
      await admin.transitionCaseStatus(
        caseRef,
        nextStatus,
        guard.userId,
        trimmedNote,
        guard.isOwner === true || (guard.permissions === undefined && guard.role === 'ADMIN'),
      );
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'case.status.transition',
        resourceType: 'case',
        resourceId: caseRef,
        outcome: 'success',
        metadata: {
          // The validated value, not the raw body field: `body.status` is `unknown`
          // until the whitelist above has accepted it, and the audit trail should say
          // what the case actually moved to.
          nextStatus,
          ...(guard.isOwner === true || (guard.permissions === undefined && guard.role === 'ADMIN')
            ? { forced: true }
            : {}),
          // The note itself is not repeated here. It is stored on the transition
          // record and appears in the consumer's email; `admin_audit_events` is
          // readable by every internal role, so a second copy there would be the one
          // copy with no guard on it.
        },
      });
    });
    return context.body(null, 204);
  });

  // ---- Resolution lifecycle (case.status.transition) ----

  app.post('/admin/cases/:caseRef/resolution/approve', async (context) => {
    const guard = await requirePermission(context, registry, 'case.status.transition');
    if (guard instanceof Response) return guard;
    const body = await bodyRecord(context);
    const type = asString(body.type);
    const note = asString(body.note) ?? '';
    const expectedVersion =
      typeof body.expectedVersion === 'number'
        ? body.expectedVersion
        : Number(body.expectedVersion);
    if (
      (type !== 'replacement' && type !== 'refund') ||
      note.trim().length < 10 ||
      note.length > 1000 ||
      !Number.isInteger(expectedVersion)
    )
      return validationError(
        context,
        'type, note (10-1000 characters), and integer expectedVersion are required.',
      );
    const refundAmountMinor =
      typeof body.refundAmountMinor === 'number'
        ? body.refundAmountMinor
        : Number(body.refundAmountMinor);
    const currency = asString(body.currency);
    if (
      type === 'refund' &&
      (!Number.isInteger(refundAmountMinor) || refundAmountMinor <= 0 || !currency)
    )
      return validationError(
        context,
        'refund approvals require a positive integer refundAmountMinor and currency.',
      );
    if (!registry.services.admin?.approveResolution)
      throw new NotImplementedServiceError('Resolution service');
    const result =
      type === 'refund' && currency
        ? await registry.services.admin.approveResolution(context.req.param('caseRef'), {
            type,
            note,
            expectedVersion,
            actorUserId: guard.userId,
            actorRole: guard.role,
            refundAmountMinor,
            currency,
          })
        : await registry.services.admin.approveResolution(context.req.param('caseRef'), {
            type: 'replacement',
            note,
            expectedVersion,
            actorUserId: guard.userId,
            actorRole: guard.role,
          });
    if (!result) throw new NotImplementedServiceError('Admin service');
    return context.json({ resolution: result }, 200);
  });

  app.post('/admin/cases/:caseRef/resolution/complete', async (context) => {
    const guard = await requirePermission(context, registry, 'case.status.transition');
    if (guard instanceof Response) return guard;
    const body = await bodyRecord(context);
    const note = asString(body.note) ?? '';
    const expectedVersion =
      typeof body.expectedVersion === 'number'
        ? body.expectedVersion
        : Number(body.expectedVersion);
    if (note.trim().length < 10 || note.length > 2000 || !Number.isInteger(expectedVersion))
      return validationError(
        context,
        'note (10-2000 characters) and integer expectedVersion are required.',
      );
    if (!registry.services.admin?.completeResolution)
      throw new NotImplementedServiceError('Resolution service');
    const externalReference = asString(body.externalReference);
    const result = externalReference
      ? await registry.services.admin.completeResolution(context.req.param('caseRef'), {
          note,
          expectedVersion,
          actorUserId: guard.userId,
          actorRole: guard.role,
          externalReference,
        })
      : await registry.services.admin.completeResolution(context.req.param('caseRef'), {
          note,
          expectedVersion,
          actorUserId: guard.userId,
          actorRole: guard.role,
        });
    if (!result) throw new NotImplementedServiceError('Admin service');
    return context.json({ resolution: result }, 200);
  });

  app.post('/admin/cases/:caseRef/resolution/shipment', async (context) => {
    const body = await bodyRecord(context);
    if (body.carrierCode !== undefined && registry.services.replacements) {
      const principal = await requirePermission(context, registry, 'replacement.shipment.write');
      if (principal instanceof Response) return principal;
      const { shipmentInputSchema } = await import('../contracts/replacement-fulfillment.js');
      return context.json(
        await registry.services.replacements.ship(
          context.req.param('caseRef'),
          shipmentInputSchema.parse(body),
          principal,
          context.req.header('Idempotency-Key') ?? '',
        ),
      );
    }
    const guard = await requirePermission(context, registry, 'case.status.transition');
    if (guard instanceof Response) return guard;
    const trackingNumber = asString(body.trackingNumber)?.trim();
    const expectedVersion =
      typeof body.expectedVersion === 'number'
        ? body.expectedVersion
        : Number(body.expectedVersion);
    if (
      !trackingNumber ||
      trackingNumber.length < 3 ||
      trackingNumber.length > 120 ||
      !Number.isInteger(expectedVersion)
    )
      return validationError(
        context,
        'trackingNumber (3-120 characters) and integer expectedVersion are required.',
      );
    let shippedAt: Date | undefined;
    const shippedAtRaw = asString(body.shippedAt);
    if (shippedAtRaw !== undefined) {
      const parsed = new Date(shippedAtRaw);
      if (Number.isNaN(parsed.getTime()))
        return validationError(context, 'shippedAt must be an ISO 8601 timestamp.');
      shippedAt = parsed;
    }
    if (!registry.services.admin?.recordShipment)
      throw new NotImplementedServiceError('Resolution service');
    const result = await registry.services.admin.recordShipment(context.req.param('caseRef'), {
      trackingNumber,
      expectedVersion,
      actorUserId: guard.userId,
      actorRole: guard.role,
      ...(shippedAt ? { shippedAt } : {}),
    });
    if (!result) throw new NotImplementedServiceError('Admin service');
    return context.json({ resolution: result }, 200);
  });

  app.post('/admin/cases/:caseRef/resolution/cancel', async (context) => {
    const guard = await requirePermission(context, registry, 'case.status.transition');
    if (guard instanceof Response) return guard;
    const body = await bodyRecord(context);
    const note = asString(body.note) ?? '';
    const expectedVersion =
      typeof body.expectedVersion === 'number'
        ? body.expectedVersion
        : Number(body.expectedVersion);
    if (note.trim().length < 10 || note.length > 2000 || !Number.isInteger(expectedVersion))
      return validationError(
        context,
        'note (10-2000 characters) and integer expectedVersion are required.',
      );
    if (!registry.services.admin?.cancelResolution)
      throw new NotImplementedServiceError('Resolution service');
    const result = await registry.services.admin.cancelResolution(context.req.param('caseRef'), {
      note,
      expectedVersion,
      actorUserId: guard.userId,
      actorRole: guard.role,
      actorIsAdministrator:
        guard.isOwner === true || (guard.permissions === undefined && guard.role === 'ADMIN'),
    });
    if (!result) throw new NotImplementedServiceError('Admin service');
    return context.json({ resolution: result }, 200);
  });

  app.get('/admin/refund-exports', async (context) => {
    const guard = await requirePermission(context, registry, 'case.export');
    if (guard instanceof Response) return guard;
    const service = registry.services.refundExports;
    if (!service)
      return json(context, 501, { title: 'Refund export service not configured.', status: 501 });
    const batches = await service.listBatches();
    return context.json({ batches }, 200);
  });

  app.post('/admin/refund-exports', async (context) => {
    try {
      const guard = await requirePermission(context, registry, 'case.export');
      if (guard instanceof Response) return guard;
      const service = registry.services.refundExports;
      if (!service)
        return json(context, 501, { title: 'Refund export service not configured.', status: 501 });
      const body = await bodyRecord(context);
      const purpose = asString(body.purpose) ?? '';
      if (purpose.trim().length === 0 || purpose.length > 500)
        return validationError(context, 'purpose is required and must be at most 500 characters.');
      const result = await service.export({
        actorUserId: guard.userId,
        actorRole: guard.role,
        purpose,
        includeExported: body.includeExported === true,
      });
      return context.body(result.csv, 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="refund-export-${result.batchId}.csv"`,
        'X-Refund-Export-Batch-Id': result.batchId,
        'X-Refund-Export-Sha256': result.sha256,
      });
    } catch (error: unknown) {
      if (error instanceof HttpProblemError) throw error;
      console.error('Backend Export Error:', error);
      const detail = error instanceof Error ? error.message : 'Failed to complete the request.';
      if (detail.includes('eligible')) {
        return json(context, 400, { title: 'Export failed', status: 400, detail });
      }
      return json(context, 500, { title: 'Internal Server Error', status: 500, detail });
    }
  });
  // ---- Reportability review close (review.close) ----

  // ---- case escalations ----------------------------------------------------
  //
  // Guarded by `review.close`: opening or closing an escalation is a compliance act —
  // the categories include legal, a regulator and the media — and that is already the
  // compliance-only permission. Widening the closed permission set for this would be a
  // larger change than the act warrants; a dedicated permission is a reasonable
  // follow-up. Deliberately no `allowLegacy`: the legacy key predates escalations and
  // should not acquire a new surface through this.

  // The seven PRD 3.4.1 classifications plus `other`, from the single source in
  // the service contract — the route validates against exactly what the enum
  // and the admin UI label.

  const ESCALATION_CATEGORIES = CASE_ESCALATION_CATEGORIES;

  app.get('/admin/cases/:caseRef/escalations', async (context) => {
    const guard = await requirePermission(context, registry, 'review.close');
    if (guard instanceof Response) return guard;
    const caseReference = context.req.param('caseRef');
    const escalations = await requireAdminTransactions(registry).run((services) =>
      services.admin.listCaseEscalations(caseReference),
    );
    return context.json({ escalations }, 200);
  });

  app.post('/admin/cases/:caseRef/escalations', async (context) => {
    const guard = await requirePermission(context, registry, 'review.close');
    if (guard instanceof Response) return guard;
    const caseReference = context.req.param('caseRef');
    const body = await bodyRecord(context);
    const category = asString(body.category);
    const reason = asString(body.reason)?.trim();
    const reviewId = asString(body.reviewId);

    if (
      !category ||
      !ESCALATION_CATEGORIES.includes(category as (typeof ESCALATION_CATEGORIES)[number])
    ) {
      return validationError(
        context,
        `category must be one of ${ESCALATION_CATEGORIES.join(', ')}.`,
      );
    }
    if (!reason || reason.length < 10) {
      return validationError(context, 'A reason of at least 10 characters is required.');
    }

    const opened = await requireAdminTransactions(registry).run(async (services) => {
      const created = await services.admin.openCaseEscalation({
        caseReference,
        category: category as (typeof ESCALATION_CATEGORIES)[number],
        reason,
        ...(reviewId ? { reviewId } : {}),
        actorStaffUserId: guard.userId,
      });
      await services.audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'case.escalation.open',
        resourceType: 'case',
        resourceId: caseReference,
        outcome: 'success',
        // The category, not the reason: an escalation reason can name counsel, a
        // regulator or a journalist, and the audit trail is readable by every internal
        // role. The reason itself lives on the row, where it can be read deliberately.
        metadata: { category },
      });
      return created;
    });
    return context.json(opened, 201);
  });

  app.post('/admin/case-escalations/:id/close', async (context) => {
    const guard = await requirePermission(context, registry, 'review.close');
    if (guard instanceof Response) return guard;
    const escalationId = context.req.param('id');
    const body = await bodyRecord(context);
    const closureEvidence = asString(body.closureEvidence)?.trim();
    if (!closureEvidence || closureEvidence.length < 10) {
      return validationError(
        context,
        'What closed this escalation must be recorded in at least 10 characters.',
      );
    }

    await requireAdminTransactions(registry).run(async (services) => {
      await services.admin.closeCaseEscalation({
        escalationId,
        closureEvidence,
        actorStaffUserId: guard.userId,
      });
      await services.audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'case.escalation.close',
        resourceType: 'case_escalation',
        resourceId: escalationId,
        outcome: 'success',
      });
    });
    return context.body(null, 204);
  });

  app.post('/admin/reportability-reviews/:id/close', async (context) => {
    // Deliberately no `allowLegacy`: a reportability decision names the person
    // who made it, and the legacy key cannot supply a real reviewer — its body
    // `reviewerId` was an unverified assertion. The M2 dual-mode window for
    // this route is closed; a safety sign-off now requires a staff session held
    // by COMPLIANCE or ADMIN (the `review.close` permission).
    const guard = await requirePermission(context, registry, 'review.close');
    if (guard instanceof Response) return guard;
    const reviewId = context.req.param('id');
    const body = await bodyRecord(context);
    const cpscReference = asString(body.cpscReference);
    const outcome = asString(body.outcome);
    const rationaleValue = asString(body.rationale) ?? '';
    // The filing date and its receipt material. Both are the operator's facts, not
    // the server's, and neither is filled in for them — see CloseReportabilityReviewInput.
    const filedAt = asString(body.filedAt);
    const filingEvidence = asString(body.filingEvidence);
    const reviewerId = guard.userId;
    // Anything that is not one of the two decisions is refused. This used to fall
    // through to 'filed', so a typo — or a missing field — closed a safety review as
    // filed with no CPSC reference and no intent to file.
    if (outcome !== 'filed' && outcome !== 'documented_non_reportable') {
      return validationError(context, "outcome must be 'filed' or 'documented_non_reportable'.");
    }
    const input = {
      outcome,
      // The resolved session principal: the reviewer is who the session says,
      // never a value the caller asserts about themselves.
      reviewerId,
      rationale: rationaleValue,
      ...(cpscReference ? { cpscReference } : {}),
      ...(filedAt ? { filedAt } : {}),
      ...(filingEvidence ? { filingEvidence } : {}),
    } as const;
    await requireAdminTransactions(registry).run(async ({ admin, audit }) => {
      await admin.closeReportabilityReview(reviewId, input);
      await audit.record({
        actorUserId: guard.userId,
        actorRole: guard.role,
        action: 'review.close',
        resourceType: 'review',
        resourceId: reviewId,
        outcome: 'success',
        // The filing date is a compliance fact every internal role may see; the receipt
        // material is not, so it stays on the review row and out of the audit trail.
        metadata: { outcome, ...(filedAt ? { filedAt } : {}) },
      });
    });
    return context.body(null, 204);
  });

  // ---- Audit read (audit.read) ----

  app.get('/admin/audit-events', async (context) => {
    const guard = await requirePermission(context, registry, 'audit.read');
    if (guard instanceof Response) return guard;
    const audit = registry.services.audit;
    if (!audit) return json(context, 501, { title: 'Audit service not configured.', status: 501 });
    const q = (name: string) => context.req.query(name);
    const since = q('since') ?? undefined;
    const until = q('until') ?? undefined;
    const outcomeParam = q('outcome');
    const outcome = (['success', 'denied', 'error'] as const).includes(
      outcomeParam as 'success' | 'denied' | 'error',
    )
      ? (outcomeParam as 'success' | 'denied' | 'error')
      : undefined;
    const page = await audit.query({
      ...(q('actorUserId') ? { actorUserId: q('actorUserId') } : {}),
      ...(q('resourceType') ? { resourceType: q('resourceType') } : {}),
      ...(q('resourceId') ? { resourceId: q('resourceId') } : {}),
      ...(q('action') ? { action: q('action') } : {}),
      ...(outcome ? { outcome } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
      limit: Math.min(Number(q('limit') ?? 100) || 100, 1000),
      ...(q('cursor') ? { cursor: q('cursor') } : {}),
    });
    return context.json(
      { events: page.events, total: page.total, nextCursor: page.nextCursor },
      200,
    );
  });
}
