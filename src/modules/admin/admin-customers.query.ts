export function parseCustomerListQuery(query: {
  page?: unknown;
  limit?: unknown;
  search?: unknown;
  q?: unknown;
}): { page: number; limit: number; search: string; skip: number } {
  const hasPage = query.page !== undefined && String(query.page) !== '';
  const page = Math.max(1, parseInt(String(query.page || '1'), 10) || 1);
  const fallback = hasPage ? 100 : 200;
  const limit = Math.min(200, Math.max(1, parseInt(String(query.limit || ''), 10) || fallback));
  const search = String(query.search || query.q || '').trim();
  return { page, limit, search, skip: (page - 1) * limit };
}
