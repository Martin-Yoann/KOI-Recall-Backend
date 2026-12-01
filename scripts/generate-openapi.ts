import { OpenAPIHono } from '@hono/zod-openapi';
import { stringify } from 'yaml';
import { registerReplacementContracts } from '../src/contracts/replacement-fulfillment.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { renderOpenApiYaml } from './openapi-document.js';

const outputPath = resolve('openapi/toc-v1.openapi.yaml');

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, renderOpenApiYaml(), 'utf8');

console.log(`Generated ${outputPath}`);

const replacementApp = new OpenAPIHono();
registerReplacementContracts(replacementApp.openAPIRegistry);
await writeFile(
  resolve('openapi/replacement-fulfillment.openapi.yaml'),
  stringify(
    replacementApp.getOpenAPIDocument({
      openapi: '3.1.0',
      info: { title: 'KOI Replacement Fulfillment Admin API', version: '1.0.0' },
    }),
    { lineWidth: 0, sortMapEntries: true },
  ),
  'utf8',
);
