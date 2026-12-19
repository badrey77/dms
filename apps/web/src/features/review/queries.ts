import {
  getGetReviewItemQueryKey,
  getListReviewItemsQueryKey,
  getReviewItem,
  isApiError,
  listReviewItems,
  type ListReviewItemsParams,
  type ReviewItem,
  type ReviewReason,
} from '@dms/api-client';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useAccess } from '../auth/access';

/** Every review query key starts with this (list: `[path, params]`, one item: `[path/id]`); `review.updated` invalidates them all. */
export const REVIEW_KEY_PREFIX = '/api/v1/review-items';

export const invalidateReview = (qc: QueryClient) =>
  qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && (q.queryKey[0] as string).startsWith(REVIEW_KEY_PREFIX) });

/** The sidebar badge: `count` of open and claimed items (`GET /review-items?limit=1`), only fetched with `review.process`. */
export function useReviewCount() {
  const { can } = useAccess();
  const allowed = can('review.process');
  const params: ListReviewItemsParams = { limit: 1 };
  const q = useQuery({
    queryKey: getListReviewItemsQueryKey(params),
    queryFn: ({ signal }) => listReviewItems(params, undefined, signal),
    enabled: allowed,
    staleTime: 15_000,
  });
  return allowed ? (q.data?.count ?? 0) : 0;
}

export function useReviewList(params: ListReviewItemsParams, enabled = true) {
  return useQuery({
    queryKey: getListReviewItemsQueryKey(params),
    queryFn: ({ signal }) => listReviewItems(params, undefined, signal),
    enabled,
    refetchInterval: 30_000,
  });
}

export function useReviewItem(id: string) {
  return useQuery({
    queryKey: getGetReviewItemQueryKey(id),
    queryFn: ({ signal }) => getReviewItem(id, undefined, signal),
  });
}

/** 409 from a claim or a write: someone else holds the item, or our lease ended. */
export const isLeaseLost = (e: unknown) => isApiError(e) && e.status === 409 && (e.code === 'REVIEW_CLAIMED' || e.code === 'REVIEW_NOT_CLAIMED');
export const isReviewClosed = (e: unknown) => isApiError(e) && e.status === 409 && e.code === 'REVIEW_CLOSED';

export const setReviewItem = (qc: QueryClient, item: ReviewItem) => qc.setQueryData(getGetReviewItemQueryKey(item.id), item);

const pct = (n: number | undefined) => (n === undefined ? '' : String(Math.round(n * 100)));

/** "Low confidence: vendor 62%" for one reason; `label` turns a field key into the template's label. */
export function reasonText(r: ReviewReason, t: TFunction, label: (key: string) => string): string {
  const field = r.field ? label(r.field) : '';
  return t(`review.reason.${r.code}`, {
    field,
    percent: pct(r.confidence),
    threshold: pct(r.threshold),
    defaultValue: r.message ?? r.code,
  });
}

/** The field to look at first: the first reason that names one. */
export const firstProblemField = (reasons: readonly ReviewReason[]) => reasons.find((r) => r.field)?.field ?? null;
