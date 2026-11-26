import { inferInstrumentFieldsFromWorldline } from './paymentMethodDisplay';

describe('inferInstrumentFieldsFromWorldline', () => {
  it('labels card captures as card even when session paymentMode was all', () => {
    const fields = inferInstrumentFieldsFromWorldline({
      paymentMode: 'all',
      tpslBankCd: 'HDFC',
      rawGatewayResponse: {
        card_id: '411111******1111',
        alias_name: 'CUSTOMER',
        tpsl_bank_cd: 'HDFC',
      },
    });
    expect(fields.methodType).toBe('card');
    expect(fields.instrument).toBe('card');
    expect(fields.displayLabel.toLowerCase()).toContain('card');
  });

  it('does not treat a card alias as UPI', () => {
    const fields = inferInstrumentFieldsFromWorldline({
      paymentMode: 'all',
      rawGatewayResponse: {
        card_id: 'abc',
        alias_name: 'something@ybl',
      },
    });
    expect(fields.methodType).toBe('card');
    expect(fields.displayLabel.toLowerCase()).toContain('card');
  });

  it('labels nested Paynimo cards paymentMode as card', () => {
    const fields = inferInstrumentFieldsFromWorldline({
      paymentMode: 'all',
      rawGatewayResponse: {
        paymentMethod: {
          paymentMode: 'cards',
          paymentTransaction: { statusCode: '0300' },
        },
      },
    });
    expect(fields.methodType).toBe('card');
    expect(fields.displayLabel.toLowerCase()).toContain('card');
  });

  it('labels UPI VPA captures as upi', () => {
    const fields = inferInstrumentFieldsFromWorldline({
      paymentMode: 'all',
      rawGatewayResponse: {
        alias_name: 'user@ybl',
        tpsl_bank_cd: 'UPI',
      },
    });
    expect(fields.methodType).toBe('upi');
    expect(fields.displayLabel.toLowerCase()).toContain('phonepe');
  });
});
