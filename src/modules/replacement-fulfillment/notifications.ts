import { EmailRenderer } from '../../platform/email/renderer.js';
export function renderReplacementEmail(
  template: string,
  variables: Record<string, string>,
  html: boolean,
) {
  const conditional = template.replace(
    /\{\{#(trackingUrl|trackingHomepageUrl)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_m, key: string, body: string) => (variables[key] ? body : ''),
  );
  if (html) return EmailRenderer.render(conditional, variables);
  return conditional.replace(/\{\{([a-zA-Z]+)\}\}/g, (_m, key: string) => variables[key] ?? '');
}
export const replacementEmailTemplates = ['en-US', 'es-US'].flatMap((locale) =>
  [false, true].map((corrected) => {
    const es = locale === 'es-US';
    const key = corrected ? 'replacement_shipment_corrected_v1' : 'replacement_shipped_v1';
    const title = es
      ? corrected
        ? 'Actualización del envío de reemplazo'
        : 'Su reemplazo ha sido enviado'
      : corrected
        ? 'Your replacement shipping details have been updated'
        : 'Your replacement has shipped';
    const intro = es
      ? 'Consulte los datos de envío registrados a continuación. El envío no confirma la entrega.'
      : 'Your registered shipping details are below. Shipment does not confirm delivery.';
    const labels = es
      ? [
          'Solicitud',
          'Productos',
          'Transportista',
          'Número de seguimiento',
          'Fecha de envío',
          'Consultar este envío',
          'Sitio oficial del transportista',
          'Ver su solicitud',
        ]
      : [
          'Claim',
          'Replacement items',
          'Carrier',
          'Tracking number',
          'Shipped at',
          'Track this shipment',
          'Carrier website for manual tracking',
          'View your claim',
        ];
    return {
      templateKey: key,
      locale,
      version: 1,
      subject: title + ' — {{caseReference}}',
      htmlBody: `<h1>${title}</h1><p>${intro}</p><p>${labels[0]}: {{caseReference}}</p><p>${labels[1]}: {{replacementItemsText}}</p><p>${labels[2]}: {{carrierName}}</p><p>${labels[3]}: {{trackingNumber}}</p><p>${labels[4]}: {{shippedAtText}}</p><p>{{noReturnText}}</p>{{#trackingUrl}}<p><a href="{{trackingUrl}}">${labels[5]}</a></p>{{/trackingUrl}}{{#trackingHomepageUrl}}<p><a href="{{trackingHomepageUrl}}">${labels[6]}</a></p>{{/trackingHomepageUrl}}<p><a href="{{actionUrl}}">${labels[7]}</a></p>`,
      textBody: `${title}\n${intro}\n${labels[0]}: {{caseReference}}\n${labels[1]}: {{replacementItemsText}}\n${labels[2]}: {{carrierName}}\n${labels[3]}: {{trackingNumber}}\n${labels[4]}: {{shippedAtText}}\n{{noReturnText}}\n{{#trackingUrl}}${labels[5]}: {{trackingUrl}}\n{{/trackingUrl}}{{#trackingHomepageUrl}}${labels[6]}: {{trackingHomepageUrl}}\n{{/trackingHomepageUrl}}${labels[7]}: {{actionUrl}}`,
    };
  }),
);
