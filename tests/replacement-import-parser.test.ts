import { describe, it, expect } from 'vitest';
import {
  parseShipmentCsv,
  csvDocument,
} from '../src/modules/replacement-fulfillment/import-parser.js';
import {
  replacementEmailTemplates,
  renderReplacementEmail,
} from '../src/modules/replacement-fulfillment/notifications.js';
describe('replacement import and notifications', () => {
  it('parses quoted CSV and preserves leading zeroes', () => {
    expect(
      parseShipmentCsv(
        '\ufeffcase_reference,carrier_code,tracking_number,shipped_at\r\nKOI-0000-12345678,test,"001abc",\r\n',
      )[0]?.tracking_number,
    ).toBe('001abc');
  });
  it('rejects repeated cases, unknown headers and oversized files', () => {
    for (const csv of [
      'case_reference,tracking_number,unknown\na,b,c',
      'case_reference,case_reference,tracking_number\na,b,c',
      'case_reference,tracking_number\na,b\na,c',
      'x'.repeat(2 * 1024 * 1024 + 1),
    ])
      expect(() => parseShipmentCsv(csv)).toThrow();
  });
  it('escapes formulas, commas and embedded newlines', () => {
    const csv = csvDocument([['=danger', 'a,b', 'line\nbreak', 'a"b']]);
    expect(csv).toBe('\ufeff"\'=danger","a,b","line\nbreak","a""b"\r\n');
  });
  it('renders authored English and Spanish with optional official links and plain text', () => {
    for (const template of replacementEmailTemplates) {
      const variables = {
        caseReference: 'KOI-0000-12345678',
        replacementItemsText: 'Product <new> x 2',
        carrierName: 'Carrier',
        trackingNumber: '001Ab',
        shippedAtText: '2026-11-30T00:00:00Z',
        trackingUrl: '',
        trackingHomepageUrl: 'https://carrier.example/track',
        actionUrl: 'https://web.example/lookup?caseReference=KOI-0000-12345678',
        noReturnText: 'No return required',
      };
      const html = renderReplacementEmail(template.htmlBody, variables, true);
      const text = renderReplacementEmail(template.textBody, variables, false);
      expect(html).not.toContain('href=""');
      expect(html).toContain('Product &lt;new&gt; x 2');
      expect(text).toContain('Product <new> x 2');
      expect(html).not.toContain('{{');
      expect(text).not.toContain('{{');
    }
  });
});
