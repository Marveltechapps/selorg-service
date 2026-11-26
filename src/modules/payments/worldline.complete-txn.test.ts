import crypto from 'crypto';
import { mapStatus, responseBelongsToTxn, verifyGatewayResponse } from './worldline.crypto';

// Fixture salt and message, signed the way Paynimo signs the SDK `msg`.
const SALT = 'unit-test-salt';
const payment = { amountInr: 54, deviceId: 'AndroidSH2' };

function signedMsg(status: string, txnRef: string, amount = '54.00'): string {
  const fields = [status, 'test', '', txnRef, '470', '900000001', amount, '', '25-11-2026 18:46:17', '', '', '', '', '', ''];
  const hash = crypto.createHash('sha512').update(`${fields.join('|')}|${SALT}`, 'utf8').digest('hex');
  return `${fields.join('|')}|${hash}`;
}

function verify(msg: string) {
  const result = verifyGatewayResponse({ payment, response: { msg, merchant_code: 'T0000' }, salt: SALT });
  return { ...result, mapped: mapStatus(result.statusCode) };
}

describe('Worldline /complete transaction binding', () => {
  it('accepts a signed SDK result for this payment', () => {
    const { hashOk, amountOk, normalized, mapped } = verify(signedMsg('0300', 'txn-this-1'));
    expect(hashOk).toBe(true);
    expect(amountOk).toBe(true);
    expect(responseBelongsToTxn(normalized, 'txn-this-1', mapped)).toBe(true);
  });

  it('rejects a genuine success from another transaction of the same amount', () => {
    const { hashOk, amountOk, normalized, mapped } = verify(signedMsg('0300', 'txn-other-9'));
    expect(hashOk && amountOk).toBe(true);
    expect(responseBelongsToTxn(normalized, 'txn-this-1', mapped)).toBe(false);
  });

  it('cannot tie a success without clnt_txn_ref to any payment', () => {
    expect(responseBelongsToTxn({ clnt_txn_ref: '' }, 'txn-this-1', 'success')).toBe(false);
    expect(responseBelongsToTxn({ clnt_txn_ref: '' }, 'txn-this-1', 'failed')).toBe(true);
    expect(responseBelongsToTxn(null, 'txn-this-1', 'cancelled')).toBe(true);
  });

  it('ignores surrounding whitespace in the reference', () => {
    expect(responseBelongsToTxn({ clnt_txn_ref: ' txn-this-1 ' }, 'txn-this-1', 'success')).toBe(true);
  });
});
