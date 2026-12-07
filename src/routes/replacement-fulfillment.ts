import { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { ApplicationRegistry } from '../composition.js';
import type { AppEnv } from '../middleware/request-context.js';
import { requirePermission, forbidden } from './admin-guard.js';
import { requireCronSecret } from './internal-jobs.js';
import {
  registerReplacementContracts,
  carrierSchema,
  replacementItemsSchema,
  shipmentInputSchema,
} from '../contracts/replacement-fulfillment.js';
import { NotImplementedServiceError } from '../shared/errors.js';
const filterSchema = z
  .object({
    campaignId: z.string().uuid().optional(),
    caseReference: z.string().max(50).optional(),
    trackingNumber: z.string().max(120).optional(),
    approvedFrom: z.iso.datetime({ offset: true }).optional(),
    approvedTo: z.iso.datetime({ offset: true }).optional(),
    stage: z.enum(['pending', 'shipped', 'missing_info', 'legacy_review']).optional(),
    page: z.coerce.number().int().min(1).optional(),
  })
  .strict();
export function registerReplacementRoutes(
  app: OpenAPIHono<AppEnv>,
  registry: ApplicationRegistry,
  cronSecret?: string,
) {
  const contracts = new OpenAPIHono<AppEnv>();
  registerReplacementContracts(contracts.openAPIRegistry);
  app.get('/admin/replacement-openapi.json', async (c) => {
    const p = await requirePermission(c, registry, 'case.queue.read');
    if (p instanceof Response) return p;
    return c.json(
      contracts.getOpenAPIDocument({
        openapi: '3.1.0',
        info: { title: 'KOI Replacement Fulfillment Admin API', version: '1.0.0' },
      }),
    );
  });
  const service = () => {
    if (!registry.services.replacements)
      throw new NotImplementedServiceError('Replacement fulfillment');
    return registry.services.replacements;
  };
  app.use('/admin/replacements/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.post('/admin/cases/:caseRef/resolution/shipment/notification-retry', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    return c.json(await service().retryNotification(c.req.param('caseRef'), p));
  });
  app.post('/admin/cases/:caseRef/resolution/replacement-enrollment', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    if (!p.isOwner) return forbidden(c, 'replacement.shipment.write');
    const raw = await requirePermission(c, registry, 'case.detail.read_pii_raw');
    if (raw instanceof Response) return raw;
    const input = z
      .object({
        policyVersionId: z.string().uuid(),
        expectedVersion: z.number().int().positive(),
        reason: z.string().trim().min(10).max(1000),
        verifiedUnshipped: z.literal(true),
      })
      .strict()
      .parse(await c.req.json());
    return c.json({ resolution: await service().enrollLegacy(c.req.param('caseRef'), input, p) });
  });
  app.get('/admin/replacements', async (c) => {
    const p = await requirePermission(c, registry, 'case.queue.read');
    if (p instanceof Response) return p;
    c.header('Cache-Control', 'no-store');
    return c.json(await service().list(filterSchema.parse(c.req.query())));
  });
  app.get('/admin/replacements/:caseRef', async (c) => {
    const p = await requirePermission(c, registry, 'case.detail.read_pii_raw');
    if (p instanceof Response) return p;
    return c.json(await service().detail(c.req.param('caseRef'), p));
  });
  app.put('/admin/cases/:caseRef/resolution/replacement-items', async (c) => {
    const p = await requirePermission(c, registry, 'case.status.transition');
    if (p instanceof Response) return p;
    const b = z
      .object({
        items: replacementItemsSchema,
        reason: z.string().trim().min(10).max(1000),
        expectedVersion: z.number().int().positive(),
      })
      .strict()
      .parse(await c.req.json());
    return c.json({
      resolution: await service().update(c.req.param('caseRef'), b, p, {
        requestId: c.get('requestId'),
      }),
    });
  });
  app.put('/admin/cases/:caseRef/resolution/delivery-contact', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    const raw = await requirePermission(c, registry, 'case.detail.read_pii_raw');
    if (raw instanceof Response) return raw;
    const b = z
      .object({
        contact: z.unknown(),
        reason: z.string().trim().min(10).max(1000),
        expectedVersion: z.number().int().positive(),
      })
      .strict()
      .parse(await c.req.json());
    return c.json({
      resolution: await service().update(c.req.param('caseRef'), b, p, {
        requestId: c.get('requestId'),
      }),
    });
  });
  app.post('/admin/replacements/:caseRef/shipment', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    return c.json(
      await service().ship(
        c.req.param('caseRef'),
        shipmentInputSchema.parse(await c.req.json()),
        p,
        c.req.header('Idempotency-Key') ?? '',
      ),
    );
  });
  app.post('/admin/cases/:caseRef/resolution/shipment/correction', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.correct');
    if (p instanceof Response) return p;
    const b = shipmentInputSchema
      .extend({ reason: z.string().trim().min(10).max(1000) })
      .parse(await c.req.json());
    const { reason, ...shipment } = b;
    return c.json(
      await service().ship(
        c.req.param('caseRef'),
        shipment,
        p,
        c.req.header('Idempotency-Key') ?? '',
        reason,
      ),
    );
  });
  app.post('/admin/replacements/export', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.export');
    if (p instanceof Response) return p;
    const raw = await requirePermission(c, registry, 'case.detail.read_pii_raw');
    if (raw instanceof Response) return raw;
    const b = z
      .object({
        caseReferences: z.array(z.string().max(50)).max(1000).optional(),
        filter: filterSchema.default({}),
        template: z.boolean().default(false),
      })
      .strict()
      .parse(await c.req.json());
    const csv = await service().export(b.filter, b.caseReferences, p, b.template);
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="replacement-${b.template ? 'template' : 'dispatch'}.csv"`,
      'Cache-Control': 'no-store',
    });
  });
  app.get('/admin/replacement-shipment-template', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    return c.body('\ufeffcase_reference,carrier_code,tracking_number,shipped_at\r\n', 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  });
  app.post('/admin/replacement-shipment-imports/preview', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    const b = z
      .object({ csv: z.string().max(2 * 1024 * 1024) })
      .strict()
      .parse(await c.req.json());
    return c.json(await service().preview(b.csv, p));
  });
  app.post('/admin/replacement-shipment-imports/:id/commit', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    return c.json(
      await service().commit(
        z.string().uuid().parse(c.req.param('id')),
        p,
        c.req.header('Idempotency-Key') ?? '',
      ),
      202,
    );
  });
  app.get('/admin/replacement-shipment-imports/:id', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    c.header('Cache-Control', 'no-store');
    return c.json(await service().progress(z.string().uuid().parse(c.req.param('id')), p));
  });
  app.get('/admin/replacement-shipment-imports/:id/results', async (c) => {
    const p = await requirePermission(c, registry, 'replacement.shipment.write');
    if (p instanceof Response) return p;
    return c.body(
      (await service().progress(z.string().uuid().parse(c.req.param('id')), p, true)) as string,
      200,
      { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' },
    );
  });
  app.get('/admin/shipping-carriers', async (c) => {
    const p = await requirePermission(c, registry, 'case.queue.read');
    if (p instanceof Response) return p;
    return c.json({ items: await service().carriers() });
  });
  app.post('/admin/shipping-carriers', async (c) => {
    const p = await requirePermission(c, registry, 'staff.manage');
    if (p instanceof Response) return p;
    if (!p.isOwner) return forbidden(c, 'staff.manage');
    return c.json(await service().saveCarrier(carrierSchema.parse(await c.req.json()), p));
  });
  app.post('/admin/campaigns/:slug/replacement-policy/draft', async (c) => {
    const p = await requirePermission(c, registry, 'campaign.publish');
    if (p instanceof Response) return p;
    return c.json(await service().prepareDraft(c.req.param('slug'), p));
  });
  app.get('/admin/campaigns/:slug/replacement-policy', async (c) => {
    const p = await requirePermission(c, registry, 'case.queue.read');
    if (p instanceof Response) return p;
    return c.json({ versions: await service().campaignPolicy(c.req.param('slug')) });
  });
  app.put('/admin/campaigns/:slug/replacement-policy', async (c) => {
    const p = await requirePermission(c, registry, 'campaign.publish');
    if (p instanceof Response) return p;
    const b = z
      .object({ versionId: z.string().uuid(), policy: z.unknown() })
      .strict()
      .parse(await c.req.json());
    return c.json(await service().savePolicy(c.req.param('slug'), b.versionId, b.policy, p));
  });
  app.get('/internal/jobs/replacement-fulfillment', async (c) => {
    if (!requireCronSecret(cronSecret, c)) return c.json({ error: 'Unauthorized' }, 401);
    const imports = await service().runBatch();
    if (!registry.jobs?.drainOutbox) throw new NotImplementedServiceError('Transactional outbox');
    const outbox = await registry.jobs.drainOutbox();
    console.info(
      JSON.stringify({
        event: 'replacement.jobs.completed',
        at: new Date().toISOString(),
        requestId: c.get('requestId'),
        imports,
        outbox,
      }),
    );
    return c.json({ imports, outbox });
  });
  app.get('/internal/jobs/replacement-imports', async (c) => {
    if (!requireCronSecret(cronSecret, c)) return c.json({ error: 'Unauthorized' }, 401);
    return c.json(await service().runBatch());
  });
}
