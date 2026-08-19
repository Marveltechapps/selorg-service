import type { ApiErrorResponse, ApiSuccessResponse, PaginationMeta } from '../types/common';

/**
 * Builds the standard `{ success, message, data, error, pagination, timestamp }` envelope
 * used by every controller response and by middleware/error.middleware.ts.
 */
export class ResponseFormatter {
  static success<T>(data: T | null = null, message = 'Success'): ApiSuccessResponse<T | null> {
    return {
      success: true,
      message,
      data,
      error: null,
      pagination: null,
      timestamp: new Date().toISOString(),
    };
  }

  static paginated<T>(
    items: T[],
    total: number,
    page: number,
    limit: number,
    message = 'Items fetched successfully',
  ): ApiSuccessResponse<T[]> & { pagination: PaginationMeta } {
    const pages = Math.max(1, Math.ceil(total / Math.max(1, limit)));
    const pagination: PaginationMeta = {
      total,
      page,
      limit,
      pages,
      hasNextPage: page < pages,
      hasPrevPage: page > 1,
    };
    return { success: true, message, data: items, error: null, pagination, timestamp: new Date().toISOString() };
  }

  static error(message: string, statusCode = 500, details?: unknown): ApiErrorResponse {
    return {
      success: false,
      message,
      data: null,
      error: { code: statusCode, message, details: details ?? null },
      pagination: null,
      timestamp: new Date().toISOString(),
    };
  }

  static validationError(
    validationErrors: Array<{ field: string; message: string }>,
    message = 'Validation failed',
  ): ApiErrorResponse {
    return {
      success: false,
      message,
      data: null,
      error: { code: 422, message: 'Validation Error', details: validationErrors },
      pagination: null,
      timestamp: new Date().toISOString(),
    };
  }

  static notFound(resourceType = 'Resource', id?: string | null): ApiErrorResponse {
    const message = id ? `${resourceType} #${id} not found` : `${resourceType} not found`;
    return this.error(message, 404);
  }
}

export default ResponseFormatter;
