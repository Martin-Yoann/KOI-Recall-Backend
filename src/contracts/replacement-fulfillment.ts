import { z, type OpenAPIHono, type RouteConfig } from '@hono/zod-openapi';
import { addressSchema } from './common.js';

export const replacementItemSchema = z
  .object({
    lineId: z.string().uuid(),
    replacementSku: z.string().trim().min(1).max(120),
    replacementName: z.string().trim().min(1).max(240),
    quantity: z.number().int().min(1).max(100),
  })
  .strict();
export const replacementItemsSchema = z
  .array(replacementItemSchema)
  .length(1)
  .refine(
    (items) => new Set(items.map((item) => item.lineId)).size === items.length,
    'Duplicate product line',
  );
export const replacementPolicySchema = z
  .object({
    workflowVersion: z.literal('no_return_v1'),
    returnRequired: z.literal(false),
    replacementSku: z.literal('CDM-CMUL-4ML-018-CT-05'),
    replacementName: z.string().trim().min(1).max(240),
    quantityRule: z.literal('approved_quantity'),
    defaultCarrierCode: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
      .nullable(),
  })
  .strict();
export const trackingNumberSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .refine(
    (value) => !/[\s\p{Cc}\p{Cf}]/u.test(value),
    'Tracking number cannot contain whitespace or control characters',
  )
  .refine(
    (value) => !/^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(value),
    'Scientific notation is not a tracking number',
  );
export const shipmentInputSchema = z
  .object({
    carrierCode: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
    trackingNumber: trackingNumberSchema,
    shippedAt: z.iso.datetime({ offset: true }).optional(),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const deliveryContactSchema = z
  .object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    phone: z.string().trim().max(40).optional(),
    address: addressSchema,
  })
  .strict();
export const carrierSchema = z
  .object({
    code: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
    name: z.string().trim().min(1).max(160),
    enabled: z.boolean(),
    officialHosts: z
      .array(z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/))
      .min(1)
      .max(10),
    trackingUrlTemplate: z.string().max(1000).nullable(),
    trackingHomepageUrl: z.string().max(1000).nullable(),
  })
  .strict();
export const replacementPublicViewSchema = z.object({
  fulfillmentStatus: z.enum(['pending', 'shipped', 'legacy_review']),
  items: z.array(z.object({ name: z.string(), quantity: z.number().int().positive() })),
  shipment: z
    .object({
      carrierCode: z.string(),
      carrierName: z.string(),
      trackingNumber: z.string(),
      shippedAt: z.string(),
      trackingUrl: z.string().nullable(),
      trackingHomepageUrl: z.string().nullable(),
    })
    .nullable(),
});

/** Shared OpenAPI registration; runtime guards remain in the dedicated route module. */
export function registerReplacementContracts(registry: OpenAPIHono['openAPIRegistry']) {
  const reference = z.object({ caseRef: z.string().regex(/^KOI-[A-Z0-9]{4}-[A-Z0-9]{8}$/) });
  const importId = z.object({ id: z.string().uuid() });
  const version = z.number().int().positive();
  const idempotency = z.object({ 'Idempotency-Key': z.string().min(1).max(160) });
  const filter = z.object({
    campaignId: z.string().uuid().optional(),
    caseReference: z.string().max(50).optional(),
    trackingNumber: z.string().max(120).optional(),
    approvedFrom: z.iso.datetime({ offset: true }).optional(),
    approvedTo: z.iso.datetime({ offset: true }).optional(),
    stage: z.enum(['pending', 'shipped', 'missing_info', 'legacy_review']).optional(),
    page: z.coerce.number().int().positive().optional(),
  });
  const json = {
    description:
      'Operation result. Reads never include delivery addresses unless raw PII access is explicitly required.',
    content: { 'application/json': { schema: z.object({}).passthrough() } },
  };
  const csv = {
    description:
      'UTF-8 BOM CSV. Sensitive downloads require replacement.export and case.detail.read_pii_raw. Export does not change business state.',
    content: { 'text/csv': { schema: z.string() } },
  };
  const problems = {
    401: { description: 'Staff session required' },
    403: { description: 'Permission required' },
    409: { description: 'Version, tracking ownership or idempotency conflict' },
    422: { description: 'Invalid input or ineligible replacement' },
  };
  const register = (
    method: 'get' | 'post' | 'put',
    path: string,
    summary: string,
    request: RouteConfig['request'] = {},
    response: typeof json | typeof csv = json,
    status = 200,
  ) =>
    registry.registerPath({
      method,
      path,
      summary,
      tags: ['Replacement fulfillment'],
      request,
      responses: { [status]: response, ...problems },
    });
  const body = (schema: z.ZodType) => ({ body: { content: { 'application/json': { schema } } } });
  register('get', '/admin/replacements', 'List masked replacement queue', { query: filter });
  register(
    'get',
    '/admin/replacements/{caseRef}',
    'Read effective delivery contact with raw PII permission',
    { params: reference },
  );
  register(
    'put',
    '/admin/cases/{caseRef}/resolution/replacement-items',
    'Confirm the single replacement SKU and approved quantity',
    {
      params: reference,
      ...body(
        z
          .object({
            items: replacementItemsSchema,
            reason: z.string().trim().min(10).max(1000),
            expectedVersion: version,
          })
          .strict(),
      ),
    },
  );
  register(
    'put',
    '/admin/cases/{caseRef}/resolution/delivery-contact',
    'Append an encrypted delivery contact correction',
    {
      params: reference,
      ...body(
        z
          .object({
            contact: deliveryContactSchema,
            reason: z.string().min(10).max(1000),
            expectedVersion: version,
          })
          .strict(),
      ),
    },
  );
  register(
    'post',
    '/admin/replacements/export',
    'Download dispatch CSV without changing fulfillment state',
    body(
      z
        .object({
          caseReferences: z.array(z.string()).min(1).max(1000).optional(),
          filter: filter.optional(),
          template: z.boolean().optional(),
        })
        .strict(),
    ),
    csv,
  );
  register(
    'get',
    '/admin/replacement-shipment-template',
    'Download blank one-case-per-row tracking template',
    {},
    csv,
  );
  register(
    'post',
    '/admin/replacement-shipment-imports/preview',
    'Validate CSV and freeze a 30 minute preview without shipping',
    body(z.object({ csv: z.string().max(2 * 1024 * 1024) }).strict()),
  );
  register(
    'post',
    '/admin/replacement-shipment-imports/{id}/commit',
    'Commit valid preview rows to durable background processing',
    { params: importId, headers: idempotency },
    json,
    202,
  );
  register('get', '/admin/replacement-shipment-imports/{id}', 'Read durable import progress', {
    params: importId,
  });
  register(
    'get',
    '/admin/replacement-shipment-imports/{id}/results',
    'Download import validation and execution results',
    { params: importId },
    csv,
  );
  register(
    'post',
    '/admin/replacements/{caseRef}/shipment',
    'Record shipment completion and enqueue a single notification atomically',
    { params: reference, headers: idempotency, ...body(shipmentInputSchema) },
  );
  register(
    'post',
    '/admin/cases/{caseRef}/resolution/shipment',
    'Record a carrier shipment or delegate to legacy shipment handling',
    { params: reference, headers: idempotency, ...body(shipmentInputSchema) },
  );
  register(
    'post',
    '/admin/cases/{caseRef}/resolution/shipment/correction',
    'Correct a shipment with an audited reason and incremented revision',
    {
      params: reference,
      headers: idempotency,
      ...body(shipmentInputSchema.extend({ reason: z.string().min(10).max(1000) })),
    },
  );
  register(
    'post',
    '/admin/cases/{caseRef}/resolution/shipment/notification-retry',
    'Retry the current logical shipment notice',
    { params: reference },
  );
  register('get', '/admin/shipping-carriers', 'Read configured official carriers');
  register(
    'post',
    '/admin/shipping-carriers',
    'Owner only create or update an official carrier',
    body(carrierSchema),
  );
  register(
    'get',
    '/admin/campaigns/{slug}/replacement-policy',
    'Read versioned replacement configuration',
    { params: z.object({ slug: z.string() }) },
  );
  register(
    'put',
    '/admin/campaigns/{slug}/replacement-policy',
    'Configure a draft replacement policy without publishing',
    {
      params: z.object({ slug: z.string() }),
      ...body(z.object({ versionId: z.string().uuid(), policy: replacementPolicySchema }).strict()),
    },
  );
  register(
    'get',
    '/internal/jobs/replacement-imports',
    'Process at most 50 rows with a 20 second start budget; CRON_SECRET bearer required',
  );
  register(
    'post',
    '/admin/cases/{caseRef}/resolution/replacement-enrollment',
    'Owner only enroll a verified unshipped legacy replacement',
    {
      params: reference,
      ...body(
        z
          .object({
            policyVersionId: z.string().uuid(),
            expectedVersion: version,
            reason: z.string().min(10).max(1000),
            verifiedUnshipped: z.literal(true),
          })
          .strict(),
      ),
    },
  );
  register(
    'post',
    '/admin/campaigns/{slug}/replacement-policy/draft',
    'Prepare an unpublished draft from existing published content; no new approvals or policy activation',
    { params: z.object({ slug: z.string() }) },
  );
  register(
    'get',
    '/internal/jobs/replacement-fulfillment',
    'Drain replacement imports then the transactional outbox; external minute scheduler and CRON_SECRET required',
  );
}
