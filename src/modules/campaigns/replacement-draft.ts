import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { DatabaseExecutor } from '../../db/client.js';
import {
  recallCampaigns,
  campaignVersions,
  campaignLocalizations,
  campaignProducts,
  campaignProductVariants,
  campaignProductIdentifiers,
  campaignProductLots,
  campaignRemedyOptions,
  campaignEvidenceRequirements,
  campaignMessageTemplates,
} from '../../db/schema/index.js';
import { ClaimValidationError, ResourceNotFoundError } from '../../shared/errors.js';
/** Clone source content into an unpublished draft. Publishing still requires fresh approvals. */
export async function prepareReplacementDraft(tx: DatabaseExecutor, slug: string) {
  const [campaign] = await tx
    .select()
    .from(recallCampaigns)
    .where(eq(recallCampaigns.slug, slug))
    .for('update');
  if (!campaign?.publishedVersionId)
    throw new ResourceNotFoundError('A published campaign is required.');
  const [existing] = await tx
    .select()
    .from(campaignVersions)
    .where(and(eq(campaignVersions.campaignId, campaign.id), eq(campaignVersions.status, 'draft')))
    .orderBy(desc(campaignVersions.versionNumber));
  if (existing)
    return { versionId: existing.id, versionNumber: existing.versionNumber, created: false };
  const [source] = await tx
    .select()
    .from(campaignVersions)
    .where(eq(campaignVersions.id, campaign.publishedVersionId));
  if (!source) throw new ClaimValidationError('Source campaign version is missing.');
  const [last] = await tx
    .select()
    .from(campaignVersions)
    .where(eq(campaignVersions.campaignId, campaign.id))
    .orderBy(desc(campaignVersions.versionNumber));
  const now = new Date();
  const [version] = await tx
    .insert(campaignVersions)
    .values({
      campaignId: campaign.id,
      versionNumber: (last?.versionNumber ?? 0) + 1,
      status: 'draft',
      schemaVersion: source.schemaVersion,
      privacyNoticeVersion: source.privacyNoticeVersion,
      privacyNoticeUrl: source.privacyNoticeUrl,
      approvals: [],
      replacementFulfillmentPolicy: null,
    })
    .returning();
  const localizations = await tx
    .select()
    .from(campaignLocalizations)
    .where(eq(campaignLocalizations.campaignVersionId, source.id));
  if (localizations.length)
    await tx.insert(campaignLocalizations).values(
      localizations.map((l) => ({
        ...l,
        campaignVersionId: version!.id,
        createdAt: now,
        updatedAt: now,
      })),
    );
  const products = await tx
    .select()
    .from(campaignProducts)
    .where(eq(campaignProducts.campaignVersionId, source.id));
  for (const p of products) {
    const productId = randomUUID();
    await tx.insert(campaignProducts).values({
      ...p,
      id: productId,
      campaignVersionId: version!.id,
      createdAt: now,
      updatedAt: now,
    });
    const variants = await tx
      .select()
      .from(campaignProductVariants)
      .where(eq(campaignProductVariants.campaignProductId, p.id));
    for (const v of variants) {
      const variantId = randomUUID();
      await tx.insert(campaignProductVariants).values({
        ...v,
        id: variantId,
        campaignProductId: productId,
        createdAt: now,
        updatedAt: now,
      });
      const identifiers = await tx
        .select()
        .from(campaignProductIdentifiers)
        .where(eq(campaignProductIdentifiers.variantId, v.id));
      if (identifiers.length)
        await tx.insert(campaignProductIdentifiers).values(
          identifiers.map((i) => ({
            ...i,
            id: randomUUID(),
            variantId,
            createdAt: now,
            updatedAt: now,
          })),
        );
    }
    const lots = await tx
      .select()
      .from(campaignProductLots)
      .where(eq(campaignProductLots.campaignProductId, p.id));
    if (lots.length)
      await tx.insert(campaignProductLots).values(
        lots.map((l) => ({
          ...l,
          id: randomUUID(),
          campaignProductId: productId,
          createdAt: now,
          updatedAt: now,
        })),
      );
  }
  const remedies = await tx
    .select()
    .from(campaignRemedyOptions)
    .where(eq(campaignRemedyOptions.campaignVersionId, source.id));
  if (remedies.length)
    await tx.insert(campaignRemedyOptions).values(
      remedies.map((r) => ({
        ...r,
        id: randomUUID(),
        campaignVersionId: version!.id,
        active: r.code === 'replacement' && r.active,
        createdAt: now,
        updatedAt: now,
      })),
    );
  const requirements = await tx
    .select()
    .from(campaignEvidenceRequirements)
    .where(eq(campaignEvidenceRequirements.campaignVersionId, source.id));
  if (requirements.length)
    await tx.insert(campaignEvidenceRequirements).values(
      requirements.map((r) => ({
        ...r,
        id: randomUUID(),
        campaignVersionId: version!.id,
        createdAt: now,
        updatedAt: now,
      })),
    );
  const templates = await tx
    .select()
    .from(campaignMessageTemplates)
    .where(eq(campaignMessageTemplates.campaignVersionId, source.id));
  if (templates.length)
    await tx.insert(campaignMessageTemplates).values(
      templates.map((t) => ({
        ...t,
        id: randomUUID(),
        campaignVersionId: version!.id,
        createdAt: now,
        updatedAt: now,
      })),
    );
  return { versionId: version!.id, versionNumber: version!.versionNumber, created: true };
}
