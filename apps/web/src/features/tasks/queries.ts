import {
  getGetTaskQueryKey,
  getListDocumentWorkflowsQueryKey,
  getListTasksQueryKey,
  getTask,
  isApiError,
  listTasks,
  type ListTasksParams,
  type TaskCountsOutput,
  type TaskDetailOutput,
} from '@dms/api-client';
import { useQuery, type QueryClient } from '@tanstack/react-query';

/** Every task query key starts with this (list: `[path, params]`, one task: `[path/id]`); `task.updated` invalidates them all. */
export const TASK_KEY_PREFIX = '/api/v1/tasks';

export const invalidateTasks = (qc: QueryClient) =>
  qc.invalidateQueries({
    predicate: (q) =>
      typeof q.queryKey[0] === 'string' && (q.queryKey[0] as string).startsWith(TASK_KEY_PREFIX),
  });

/** Runs on a document (the Workflow tab, the status badge) and the document itself. */
export const invalidateWorkflowsOf = (qc: QueryClient, documentId: string) =>
  qc.invalidateQueries({ queryKey: getListDocumentWorkflowsQueryKey(documentId) });

export const taskHref = (id: string) => `/tasks/${encodeURIComponent(id)}`;

/** The sidebar badge and the tab counts: `counts` of any list answer (they ignore the filters). */
export function useTaskCounts(): TaskCountsOutput | null {
  const params: ListTasksParams = { view: 'mine', limit: 1 };
  const q = useQuery({
    queryKey: getListTasksQueryKey(params),
    queryFn: ({ signal }) => listTasks(params, undefined, signal),
    staleTime: 15_000,
    refetchInterval: 60_000,
  });
  return q.data?.counts ?? null;
}

export function useTaskList(params: ListTasksParams) {
  return useQuery({
    queryKey: getListTasksQueryKey(params),
    queryFn: ({ signal }) => listTasks(params, undefined, signal),
    refetchInterval: 30_000,
  });
}

export function useTask(id: string) {
  return useQuery({
    queryKey: getGetTaskQueryKey(id),
    queryFn: ({ signal }) => getTask(id, undefined, signal),
    refetchInterval: 30_000,
  });
}

const is409 = (e: unknown, code: string) => isApiError(e) && e.status === 409 && e.code === code;
/** Someone else holds the task. */
export const isTaskClaimed = (e: unknown) => is409(e, 'TASK_CLAIMED');
/** The task was completed or cancelled meanwhile. */
export const isTaskClosed = (e: unknown) => is409(e, 'TASK_CLOSED');
export const isCommentRequired = (e: unknown) =>
  isApiError(e) && e.status === 422 && e.code === 'COMMENT_REQUIRED';
export const isWorkflowRunning = (e: unknown) => is409(e, 'WORKFLOW_RUNNING');

export const setTaskDetail = (qc: QueryClient, task: TaskDetailOutput) =>
  qc.setQueryData(getGetTaskQueryKey(task.id), task);
