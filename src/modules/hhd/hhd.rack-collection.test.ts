import { isMissingCollectionError } from './hhd.models';

describe('HHD rack collection bootstrap', () => {
  it('recognises Mongo namespace errors from a brand-new database', () => {
    expect(isMissingCollectionError({ code: 26, message: 'ns does not exist: sodakku.hhd_racks' })).toBe(true);
    expect(isMissingCollectionError({ codeName: 'NamespaceNotFound' })).toBe(true);
    expect(isMissingCollectionError({ message: 'ns does not exist: sodakku.hhd_racks' })).toBe(true);
  });

  it('does not treat other rack lookup failures as a missing collection', () => {
    expect(isMissingCollectionError({ code: 11000, message: 'duplicate key' })).toBe(false);
    expect(isMissingCollectionError(new Error('connection timed out'))).toBe(false);
  });
});
