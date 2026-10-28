import { parseCustomerListQuery } from './admin-customers.query';

describe('parseCustomerListQuery', () => {
  it('pages past the old 200-row cap when a page is requested', () => {
    expect(parseCustomerListQuery({ page: '3', limit: '100', q: 'chennai' })).toEqual({
      page: 3,
      limit: 100,
      search: 'chennai',
      skip: 200,
    });
  });

  it('keeps the historical first page when the caller does not ask for a page', () => {
    expect(parseCustomerListQuery({}).limit).toBe(200);
    expect(parseCustomerListQuery({ search: 'a' }).page).toBe(1);
  });
});
