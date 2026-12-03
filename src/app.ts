import { ZodError } from 'zod';
import { registerReplacementRoutes } from './routes/replacement-fulfillment.js';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import {
  createDefaultRegistry,
  createRateLimiter,
  type ApplicationRegistry,
} from './composition.js';
import { loadConfig, type AppConfig } from './config/env.js';
import { buildOpenApiConfig } from './contracts/toc.js';
import {
  bodyLimit,
  DEFAULT_JSON_BODY_LIMIT,
  DEFAULT_WEBHOOK_BODY_LIMIT,
} from './middleware/body-limit.js';
import { rateLimitMiddleware, type RateLimiter } from './middleware/rate-limit.js';
import { requestContext, type AppEnv } from './middleware/request-context.js';
import { consoleSafeLogger } from './platform/observability/logger.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerCampaignRoutes } from './routes/campaigns.js';
import { registerCaseStatusLookupRoutes } from './routes/case-status-lookups.js';
import { registerClaimRoutes } from './routes/claims.js';
import { registerConsumerAuthRoutes } from './routes/consumer-auth.js';
import { DEV_BLOB_UPLOAD_TOKEN_HEADER, registerDevBlobRoutes } from './routes/dev-blobs.js';
import { registerDisposalRoutes } from './routes/disposal.js';
import { registerDocumentRoutes } from './routes/documents.js';
import { notImplementedJobHandler, registerInternalJobRoutes } from './routes/internal-jobs.js';
import { registerProductCheckRoutes } from './routes/product-checks.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { problem } from './routes/shared.js';
import {
  configureProblemTypeBase,
  HttpProblemError,
  NotImplementedServiceError,
  problemType,
} from './shared/errors.js';

export interface AppDependencies {
  config?: AppConfig;
  rateLimiter?: RateLimiter;
  registry?: ApplicationRegistry;
  /**
   * Optional override for the registry database readiness probe.
   */
  readyCheck?: () => Promise<boolean>;
}

/**
 * Headers a browser is allowed to send.
 *
 * Exported so a test can hold it against the request contracts. A custom header
 * that is missing from this list is never rejected by the API — the browser
 * preflight fails first, and the client can only report a network error, which
 * looks like an outage rather than a configuration mistake. `X-Disposal-Token`
 * shipped that way and was caught by loading the page, not by any test.
 *
 * `tests/cors-headers.test.ts` enumerates every header parameter in the OpenAPI
 * document and fails if one is absent here, so the next header cannot repeat it.
 */
export const CORS_ALLOW_HEADERS: readonly string[] = [
  'Content-Type',
  'Authorization',
  'Idempotency-Key',
  'X-Draft-Token',
  'X-Disposal-Token',
  'X-Request-Id',
  // The development upload endpoint is a browser POST with this custom header, so the
  // browser's preflight asks for it before sending anything. Without the entry the
  // preflight fails and the client reports a network error — which is what happened:
  // the path worked from curl and could not work from a page. It is listed here rather
  // than derived from the contract, because this route is intentionally not published.
  DEV_BLOB_UPLOAD_TOKEN_HEADER,
];
export function createApp(dependencies: AppDependencies = {}) {
  const config = dependencies.config ?? loadConfig();
  const registry = dependencies.registry ?? createDefaultRegistry(config);
  // T6.5 (O6): Problem Details type URIs carry the deployment's stable domain.
  configureProblemTypeBase(`${config.PROBLEM_BASE_URL.replace(/\/$/, '')}/problems/`);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, context) => {
      if (result.success) return;
      return context.json(
        {
          type: problemType('validation-error'),
          title: 'Invalid Request',
          status: 400,
          detail: 'The request did not satisfy the API contract.',
          requestId: context.get('requestId'),
          errors: result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
        { 'Content-Type': 'application/problem+json' },
      );
    },
  });

  app.use('*', requestContext);
  app.use('*', secureHeaders());
  app.use(
    '*',
    cors({
      origin: (origin) => (config.allowedOrigins.includes(origin) ? origin : ''),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [...CORS_ALLOW_HEADERS],
      exposeHeaders: [
        'ETag',
        'Content-Language',
        'X-Request-Id',
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'Content-Disposition',
        'X-Refund-Export-Batch-Id',
        'X-Refund-Export-Sha256',
      ],
      maxAge: 600,
    }),
  );
  // T6.1 (O6): a limiter keyed on the hashed client source + route category.
  // Selected from config so a shared store is used wherever it is configured;
  // tests may still inject their own limiter.
  const rateLimiter = dependencies.rateLimiter ?? createRateLimiter(config);
  app.use('/v1/*', rateLimitMiddleware(rateLimiter));
  app.use(
    '/admin/sessions',
    rateLimitMiddleware(rateLimiter, { category: 'admin-login', methods: ['POST'] }),
  );
  // T6.2 (O6): strict body caps — JSON/claim bodies are small; provider
  // webhooks get a slightly larger allowance. Attachments never pass through
  // here (they go straight to Private Blob).
  // Consumer profile/avatar uploads carry a base64 data URL (up to ~512 KiB),
  // so they get a larger cap than the default JSON limit.
  app.use('/v1/consumer-auth/me', bodyLimit(768 * 1024));
  app.use('/v1/*', bodyLimit(DEFAULT_JSON_BODY_LIMIT));
  app.use('/admin/*', (c, next) =>
    bodyLimit(
      c.req.path === '/admin/replacement-shipment-imports/preview'
        ? 4 * 1024 * 1024
        : DEFAULT_JSON_BODY_LIMIT,
    )(c as Context<AppEnv, string>, next),
  );
  app.use('/webhooks/*', bodyLimit(DEFAULT_WEBHOOK_BODY_LIMIT));

  // Liveness is independent of database availability. Readiness probes real SQL.
  app.get('/health/live', (context) => context.json({ status: 'ok', service: 'koi-recall-api' }));
  const readyCheck =
    dependencies.readyCheck ?? registry.readyCheck ?? (() => Promise.resolve(false));
  app.get('/health/ready', async (context) => {
    context.header('Cache-Control', 'no-store');
    const ready = await Promise.resolve()
      .then(readyCheck)
      .catch(() => false);
    return ready
      ? context.json({ status: 'ok', service: 'koi-recall-api' }, 200)
      : context.json(
          {
            type: problemType('dependency-unavailable'),
            title: 'Not Ready',
            status: 503,
            detail: 'Required configuration or dependencies are not ready.',
            requestId: context.get('requestId'),
          },
          503,
          { 'Content-Type': 'application/problem+json' },
        );
  });

  // Route handlers live in src/routes/*; app.ts only wires them in declaration
  // order so the OpenAPI path listing and registration stay centralized here.
  registerAdminRoutes(app, registry, {
    adminApiKey: config.ADMIN_API_KEY,
    staffService: registry.services.staff,
    auditService: registry.services.audit,
    crypto: registry.platform.crypto,
  });
  registerReplacementRoutes(app, registry, config.CRON_SECRET);
  registerCampaignRoutes(app, registry);
  registerProductCheckRoutes(app, registry);
  registerDocumentRoutes(app, registry);
  registerClaimRoutes(app, registry);
  registerConsumerAuthRoutes(app, {
    email: registry.platform.email,
    consumerWebBaseUrl: config.CONSUMER_WEB_BASE_URL,
  });
  registerCaseStatusLookupRoutes(app, registry);
  registerDisposalRoutes(app, registry);
  // Registers itself only when the filesystem adapter is the configured store.
  registerDevBlobRoutes(app, registry);
  registerInternalJobRoutes(app, config.CRON_SECRET, {
    drainOutbox: registry.jobs?.drainOutbox ?? notImplementedJobHandler('Outbox processing'),
    cleanupDrafts: registry.jobs?.cleanupDrafts ?? notImplementedJobHandler('Draft cleanup'),
  });
  registerWebhookRoutes(app, registry, config);

  app.doc('/openapi.json', buildOpenApiConfig(config.PROBLEM_BASE_URL));

  app.notFound((context) =>
    context.json(
      {
        type: problemType('not-found'),
        title: 'Not Found',
        status: 404,
        detail: 'The requested API route does not exist.',
        instance: new URL(context.req.url).pathname,
        requestId: context.get('requestId'),
      },
      404,
      { 'Content-Type': 'application/problem+json' },
    ),
  );

  app.onError((error, context: Context<AppEnv>) => {
    const replacementRequest =
      /^\/admin\/(?:replacements(?:\/|$)|replacement-shipment-imports(?:\/|$)|shipping-carriers(?:\/|$)|cases\/[^/]+\/resolution\/(?:replacement-items|replacement-enrollment|shipment|delivery-contact)(?:\/|$)|campaigns\/[^/]+\/replacement-policy(?:\/|$))/.test(
        context.req.path,
      );
    if (error instanceof ZodError && replacementRequest)
      return context.json(
        {
          type: problemType('validation-error'),
          title: 'Invalid Request',
          status: 422,
          detail: 'The request does not satisfy the required fields.',
          requestId: context.get('requestId'),
        },
        422,
        { 'Content-Type': 'application/problem+json' },
      );
    if (error instanceof NotImplementedServiceError) {
      return context.json(problem(context.get('requestId'), error.capability), 501, {
        'Content-Type': 'application/problem+json',
      });
    }
    if (error instanceof HttpProblemError) {
      const status = error.status as ContentfulStatusCode;
      return context.json(
        {
          type: error.type,
          title: error.title,
          status: error.status,
          detail: error.message,
          requestId: context.get('requestId'),
        },
        status,
        { 'Content-Type': 'application/problem+json' },
      );
    }
    consoleSafeLogger.error('Unhandled API error', {
      requestId: context.get('requestId'),
      errorCode: error.name,
      // Database messages and stacks can contain contact values or tokens.
      ...(replacementRequest ? {} : { errorMessage: error.message, stack: error.stack }),
    });
    return context.json(
      {
        type: problemType('internal-error'),
        title: 'Internal Server Error',
        status: 500,
        detail: 'The server could not complete the request.',
        requestId: context.get('requestId'),
      },
      500,
      { 'Content-Type': 'application/problem+json' },
    );
  });

  return app;
}
