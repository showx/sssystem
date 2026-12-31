import {
  type AnalysisQuery,
  type AnalysisResult,
  type AppStatus,
  type Dashboard,
  type EventMeta,
  type Project,
  type PropMeta,
  type PropRef,
  type Report,
  type Role,
  SYSTEM_EVENT_PROPS,
  type Tree,
} from '@gda/shared';
import { QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useMemo } from 'react';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = { ok: true }>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch('/api' + url, {
      method,
      signal,
      headers: { 'X-Requested-With': 'fetch', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new HttpError(0, '无法连接服务器，请检查网络');
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // 会话过期：重新取状态，外层会切到登录页
    if (res.status === 401 && url !== '/login') void queryClient.invalidateQueries({ queryKey: ['status'] });
    throw new HttpError(res.status, (json as { error?: string } | null)?.error ?? `请求失败（${res.status}）`);
  }
  return json as T;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: (n, e) => n < 2 && e instanceof HttpError && (e.status === 0 || e.status === 503),
    },
  },
});

export const useStatus = () => useQuery({ queryKey: ['status'], queryFn: () => api<AppStatus>('GET', '/status') });

// ---- 当前项目 ----

export interface Names {
  events: EventMeta[];
  /** 含账号 ID、访客 ID、IP 等系统字段 */
  props: PropMeta[];
  event: (name: string) => string;
  prop: (ref: PropRef) => string;
  find: (ref: PropRef) => PropMeta | undefined;
}

export interface ProjectCtx {
  project: Project;
  projects: Project[];
  role: Role;
  canEdit: boolean;
  names: Names;
}

export const ProjectContext = createContext<ProjectCtx | null>(null);
export function useProject(): ProjectCtx {
  const c = useContext(ProjectContext);
  if (!c) throw new Error('缺少项目上下文');
  return c;
}

const SYSTEM: PropMeta[] = Object.entries(SYSTEM_EVENT_PROPS).map(([name, s]) => ({
  scope: 'event',
  name,
  type: s.type,
  displayName: s.label,
  description: '',
  hidden: false,
  createdAt: 0,
}));

export function useDict(pid: number): { names: Names; loading: boolean } {
  const { data, isPending } = useQuery({
    queryKey: ['dict', pid],
    queryFn: () => api<{ events: EventMeta[]; props: PropMeta[] }>('GET', `/projects/${pid}/dict`),
    staleTime: 60_000,
  });
  const names = useMemo<Names>(() => {
    const events = data?.events ?? [];
    const props = [...(data?.props ?? []), ...SYSTEM];
    const e = new Map(events.map((x) => [x.name, x.displayName || x.name]));
    const p = new Map(props.map((x) => [x.scope + ':' + x.name, x]));
    const find = (r: PropRef) => p.get(r.scope + ':' + r.name);
    return { events, props, event: (n) => (n === '*' ? '任意事件' : (e.get(n) ?? n)), prop: (r) => find(r)?.displayName || r.name, find };
  }, [data]);
  return { names, loading: isPending };
}

// ---- 查询 ----

export const useTree = (pid: number) => useQuery({ queryKey: ['tree', pid], queryFn: () => api<Tree>('GET', `/projects/${pid}/tree`) });
export const useReports = (pid: number) => useQuery({ queryKey: ['reports', pid], queryFn: () => api<Report[]>('GET', `/projects/${pid}/reports`) });
export const useDashboard = (pid: number, id: number) =>
  useQuery({ queryKey: ['dashboard', pid, id], queryFn: () => api<Dashboard>('GET', `/projects/${pid}/dashboards/${id}`) });

export const analysisKey = (pid: number, q: AnalysisQuery | null) => ['analysis', pid, q];
export const useAnalysis = (pid: number, q: AnalysisQuery | null) =>
  useQuery({
    queryKey: analysisKey(pid, q),
    queryFn: ({ signal }) => api<AnalysisResult>('POST', `/projects/${pid}/query`, q, signal),
    enabled: !!q,
    staleTime: 5 * 60_000,
    placeholderData: (prev) => (prev && q && prev.type === q.type ? prev : undefined),
  });

/** 保存类操作之后刷新相关数据。 */
export function useRefresh() {
  const qc = useQueryClient();
  return (...keys: string[]) => Promise.all(keys.map((k) => qc.invalidateQueries({ queryKey: [k] })));
}
