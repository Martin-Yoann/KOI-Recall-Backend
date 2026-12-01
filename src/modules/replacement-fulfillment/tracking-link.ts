import type { TrackingCarrier } from './types.js';

function officialUrl(value: string, carrier: TrackingCarrier): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash)
      return null;
    if (!carrier.officialHosts.some((host) => host.toLowerCase() === url.hostname.toLowerCase()))
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Only owner-configured HTTPS destinations; never accepts a user-supplied URL. */
export function buildCarrierTrackingUrl(
  carrier: TrackingCarrier,
  trackingNumber: string,
): string | null {
  const template = carrier.trackingUrlTemplate;
  if (!template || !trackingNumber || template.split('{trackingNumber}').length !== 2) return null;
  // A placeholder in the authority could turn a tracking value into a destination.
  if (
    !template.startsWith('https://') ||
    (template.slice(8).split(/[/?#]/)[0] ?? '').includes('{trackingNumber}')
  )
    return null;
  return officialUrl(
    template.replace('{trackingNumber}', encodeURIComponent(trackingNumber)),
    carrier,
  );
}
export function buildCarrierHomepageUrl(carrier: TrackingCarrier): string | null {
  return carrier.trackingHomepageUrl ? officialUrl(carrier.trackingHomepageUrl, carrier) : null;
}
