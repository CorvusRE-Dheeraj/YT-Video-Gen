import { z } from 'zod';

/** Consistent error envelope returned by every API endpoint. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.string().max(40).optional(),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** Header required on every state-changing request (CSRF defence in depth with SameSite cookies). */
export const CSRF_HEADER = 'x-studio-csrf';
export const CSRF_HEADER_VALUE = '1';
