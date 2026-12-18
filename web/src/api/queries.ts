import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { enc, getJson, sendJson } from './client';
import { useProjectEvents } from '../hooks/useProjectEvents';
import { liveInterval } from '../lib/projectEvents';
import { CHAT_PAGE_SIZE, WEB_CONVERSATION } from '../lib/chat';
import { TERMINAL } from './types';
import type {
  AnswerBody, AuditPage, ChatMessage, Digest, JobDetail, JobPage, RepoCreate, RepoPatch, RepoStatus, RequestList, RunRepoRequest, RunRepoResponse, Summary,
} from './types';

export const POLL_MS = 5000;
const PAGE_SIZE = 50;

export const keys = {
  summary: ['summary'] as const,
  repos: ['repos'] as const,
  digest: ['digest'] as const,
  repo: (id: string) => ['repo', id] as const,
  jobs: (repo: string, statuses: string[]) => ['jobs', repo, statuses.join(',')] as const,
  job: (id: string) => ['job', id] as const,
  audit: (repo: string) => ['audit', repo] as const,
  openRequests: (repo: string) => ['requests', 'open', repo] as const,
};

export const useSummary = () =>
  useQuery({ queryKey: keys.summary, queryFn: () => getJson<Summary>('/summary'), refetchInterval: POLL_MS });

export const useRepos = (poll = true) =>
  useQuery({ queryKey: keys.repos, queryFn: () => getJson<RepoStatus[]>('/repos'), refetchInterval: poll ? POLL_MS : false });

export const useDigest = () =>
  useQuery({ queryKey: keys.digest, queryFn: () => getJson<Digest>('/digest'), refetchInterval: POLL_MS });

/** Follows the project channel (task 015): no polling while it is connected, 30 s while it is not. */
export function useRepo(id: string) {
  const { connected } = useProjectEvents(id);
  return useQuery({
    queryKey: keys.repo(id),
    queryFn: () => getJson<RepoStatus>(`/repos/${enc(id)}`),
    refetchInterval: liveInterval(connected, POLL_MS),
    retry: (n, err) => (err as { status?: number }).status !== 404 && n < 2,
  });
}

export const useJob = (id: string) =>
  useQuery({
    queryKey: keys.job(id),
    queryFn: () => getJson<JobDetail>(`/jobs/${enc(id)}`),
    // An open request can be answered or superseded elsewhere; a chain with a live run changes under us (task 016).
    refetchInterval: (query) => {
      const d = query.state.data;
      const liveChain = (d?.chain?.length ?? 0) > 1 && d?.chain?.some((e) => !TERMINAL.includes(e.status));
      return d?.input_request?.state === 'open' || liveChain ? POLL_MS : false;
    },
    retry: (n, err) => (err as { status?: number }).status !== 404 && n < 2,
  });

/** Cursor-paged job list. Polls only while a single page is loaded, so "Load more" doesn't refetch everything. */
export function useJobsInfinite(repo: string, statuses: string[], follow = false) {
  const { connected } = useProjectEvents(follow && repo ? repo : null);
  const interval = liveInterval(follow && repo ? connected : undefined, POLL_MS);
  const q = useInfiniteQuery({
    queryKey: keys.jobs(repo, statuses),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (repo) p.set('repo', repo);
      if (statuses.length) p.set('status', statuses.join(','));
      if (pageParam) p.set('before', pageParam);
      return getJson<JobPage>(`/jobs?${p}`);
    },
    getNextPageParam: (last) => last.next,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) <= 1 ? interval : false),
  });
  return q;
}

/** Small, polled slice of the newest jobs (optionally by status) for overview widgets. Same endpoint as the table. */
export const useRecentJobs = (statuses: string[], limit = 6, repo = '') =>
  useQuery({
    queryKey: ['jobs', 'recent', repo, statuses.join(','), limit],
    queryFn: () => {
      const p = new URLSearchParams({ limit: String(limit) });
      if (statuses.length) p.set('status', statuses.join(','));
      if (repo) p.set('repo', repo);
      return getJson<JobPage>(`/jobs?${p}`);
    },
    refetchInterval: POLL_MS,
  });

/** Audit log, newest first, cursor = audit id. Not polled: our own writes invalidate it. */
export const useAuditInfinite = (repo: string) =>
  useInfiniteQuery({
    queryKey: keys.audit(repo),
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (repo) p.set('repo', repo);
      if (pageParam !== null) p.set('before', String(pageParam));
      return getJson<AuditPage>(`/audit?${p}`);
    },
    getNextPageParam: (last) => last.next,
  });

// ---- writes ----
// Mutations that carry a token use gcTime 0 and must be called inside the modal body (unmounted on close), so
// mutation `variables` (which hold the token) live no longer than the form. Never put a token in a query key.

const refreshRepo = (qc: QueryClient, id: string) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: keys.repo(id) }),
    qc.invalidateQueries({ queryKey: keys.repos }),
    qc.invalidateQueries({ queryKey: keys.audit(id) }),
  ]);

export function useCreateRepo() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (body: RepoCreate) => sendJson<RepoStatus>('POST', '/repos', body),
    onSuccess: () =>
      Promise.all([qc.invalidateQueries({ queryKey: keys.repos }), qc.invalidateQueries({ queryKey: keys.summary })]),
  });
}

export function useUpdateRepo(id: string) {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (patch: RepoPatch) => sendJson<RepoStatus>('PATCH', `/repos/${enc(id)}`, patch),
    onSuccess: (st, patch) => {
      qc.setQueryData<RepoStatus>(keys.repo(id), (old) => (old ? { ...old, ...st } : st)); // instant switch/header
      const extra = 'enabled' in patch // disabling fails queued jobs
        ? [qc.invalidateQueries({ queryKey: ['jobs'] }), qc.invalidateQueries({ queryKey: keys.summary })]
        : [];
      return Promise.all([refreshRepo(qc, id), ...extra]);
    },
  });
}

export function useSetToken(id: string) {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (token: string) => sendJson('PUT', `/repos/${enc(id)}/token`, { token }),
    onSuccess: () => refreshRepo(qc, id),
  });
}

/** onDeleted runs first (navigate away) so the repo page doesn't refetch a 404 before unmounting. */
export function useDeleteRepo(id: string, onDeleted: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => sendJson('DELETE', `/repos/${enc(id)}`),
    onSuccess: () => {
      onDeleted();
      qc.removeQueries({ queryKey: keys.repo(id) });
      qc.removeQueries({ queryKey: keys.audit(id) });
      return Promise.all([qc.invalidateQueries({ queryKey: keys.repos }), qc.invalidateQueries({ queryKey: keys.summary })]);
    },
  });
}

// ---- input requests ----

export function useOpenRequests(repoId: string) {
  const { connected } = useProjectEvents(repoId);
  return useQuery({
    queryKey: keys.openRequests(repoId),
    queryFn: () => getJson<RequestList>(`/requests?${new URLSearchParams({ state: 'open', repoId })}`),
    refetchInterval: liveInterval(connected, POLL_MS),
  });
}

/** Every request, newest first, polled; chat cards pick theirs by id so a stale card shows its current state. */
export const useAllRequests = (enabled = true) =>
  useQuery({
    queryKey: ['requests', 'all'] as const,
    queryFn: () => getJson<RequestList>('/requests?state=all'),
    refetchInterval: POLL_MS,
    enabled,
  });

/** Manual run. Refetches also after a refusal: a 409 means a request opened (or changed) under the modal. */
export function useRunRepo(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: RunRepoRequest) => sendJson<RunRepoResponse>('POST', `/repos/${enc(id)}/run`, body),
    // Not returned: the caller navigates to the new job without waiting for the refetches.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['requests'] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['job'] }); // a forced run abandons the request shown on its job page
      void qc.invalidateQueries({ queryKey: keys.summary });
      void refreshRepo(qc, id);
    },
  });
}

/** Refetch also after a refusal: a 409 usually means the request changed under us. */
function useRequestMutation<V, T>(jobId: string, mutationFn: (v: V) => Promise<T>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.job(jobId) }),
        qc.invalidateQueries({ queryKey: ['jobs'] }),
        qc.invalidateQueries({ queryKey: keys.summary }),
      ]),
  });
}

export const useAnswerRequest = (jobId: string, requestId: number) =>
  useRequestMutation(jobId, (body: AnswerBody) => sendJson<{ job_id: string }>('POST', `/requests/${requestId}/answer`, body));

export const useFreshRun = (jobId: string, requestId: number) =>
  useRequestMutation(jobId, (body: AnswerBody) => sendJson<{ job_id: string }>('POST', `/requests/${requestId}/fresh-run`, body));

export const useAbandonRequest = (jobId: string, requestId: number) =>
  useRequestMutation(jobId, () => sendJson('POST', `/requests/${requestId}/abandon`, {}));

/** Cancel a queued, pulling or running job. Refetches also after a refusal: a 409 means it finished under us. */
export const useCancelJob = (jobId: string) =>
  useRequestMutation(jobId, () => sendJson<{ id: string; status: string }>('POST', `/jobs/${enc(jobId)}/cancel`, {}));

/** Send text to a running job (task 019). Refetches also after a refusal: a 409 means the job finished under us. */
export const useSendToJob = (jobId: string) =>
  useRequestMutation(jobId, (body: { text: string }) =>
    sendJson<{ id: string; status: string; delivered_via: string; next_job_id: string | null }>('POST', `/jobs/${enc(jobId)}/messages`, body));

// ---- chat ----

export const chatKey = ['chat', 'web'] as const;

export const fetchChatAfter = (after: number, conversation: string = WEB_CONVERSATION) =>
  getJson<{ messages: ChatMessage[] }>(`/chat/messages?${new URLSearchParams({ conversation, after: String(after), limit: String(CHAT_PAGE_SIZE) })}`).then((r) => r.messages);

export const sendChatMessage = (text: string, conversation: string = WEB_CONVERSATION) =>
  sendJson<{ id: number }>('POST', '/chat/messages', { text, conversation });

/** Confirm or cancel a pending chat action. Refetches also after a refusal: a 409 means the state changed under us. */
export function useConfirmAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, verb }: { id: number; verb: 'confirm' | 'cancel' }) =>
      sendJson<{ state: string; job_id?: string }>('POST', `/chat/actions/${id}/${verb}`, {}),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['requests'] }),
        qc.invalidateQueries({ queryKey: ['jobs'] }),
        qc.invalidateQueries({ queryKey: keys.summary }),
      ]),
  });
}
