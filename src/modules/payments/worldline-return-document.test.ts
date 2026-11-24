import { buildWorldlineReturnDocument } from './payments.controller';

describe('Worldline return document', () => {
  const html = buildWorldlineReturnDocument(
    'https://www.selorg.com/checkout/payment?paynimo_bridge=1&status=success',
    'success',
    'Payment received',
    'Payment received. Returning to Selorg…',
  );

  it('does not meta-refresh the app WebView onto the website', () => {
    const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
    expect(head).not.toContain('http-equiv="refresh"');
    expect(html).toContain('<noscript><meta http-equiv="refresh"');
    expect(html).toContain('window.ReactNativeWebView');
    expect(html).toContain("type: 'return-nav'");
    const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'));
    expect(script.indexOf('return;')).toBeLessThan(script.indexOf('window.location.replace'));
  });

  it('still sends a normal browser on to the website result page', () => {
    expect(html).toContain('window.location.replace');
    expect(html).toContain('paynimo_bridge=1');
    expect(html).toContain('<noscript>');
  });
});
