import { useEffect, useId, useReducer, useRef } from 'react';

type Task = { key: string; title: string; status: 'running' | 'completed' | 'failed' | 'cancelled'; update: { text: string; at: string } | null };
type Snapshot = { epoch: string; count: number; rows: Task[] };
type View = {
  open: boolean; epoch: string | null; count: number | null; rows: Task[]; expanded: string[]; read: string[];
};
type Action = { type: 'panel' } | { type: 'invalidate' } | { type: 'toggle'; key: string }
  | { type: 'snapshot'; open: boolean; watch: string; data: Snapshot };

const watched = (view: View) => view.rows.filter(row => row.status !== 'running' || view.expanded.includes(row.key)).map(row => row.key).join(',');
const emptyView: View = { open: false, epoch: null, count: null, rows: [], expanded: [], read: [] };
const statusLabel = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' };

function reduce(view: View, action: Action): View {
  if (action.type === 'panel') return { ...view, open: !view.open, rows: [], expanded: [], read: [] };
  if (action.type === 'invalidate') return { ...emptyView, open: view.open };
  if (action.type === 'toggle') {
    const { key } = action;
    if (view.expanded.includes(key)) return { ...view, expanded: view.expanded.filter(id => id !== key) };
    return { ...view, expanded: [...view.expanded, key], read: view.read.filter(id => id !== key) };
  }
  if (action.open !== view.open || action.watch !== watched(view)) return view;
  const { epoch, count, rows } = action.data;
  if (!view.open || epoch !== view.epoch) return { ...emptyView, open: view.open, epoch, count, rows: view.open ? rows.filter(row => row.status === 'running') : [] };
  // Rebuild from the fresh authorized rows, using the previous order only.
  // A disappeared row is never filled from cache (it may have lost access).
  const next = new Map(rows.map(row => [row.key, row]));
  const ordered = view.rows.flatMap(row => {
    const current = next.get(row.key);
    next.delete(row.key);
    return current ? [current] : [];
  });
  return { ...view, count, rows: [...ordered, ...next.values()],
    expanded: view.expanded.filter(key => rows.some(row => row.key === key)), read: action.watch.split(',') };
}

export function BranchActivity() {
  const [view, dispatch] = useReducer(reduce, emptyView);
  const anchor = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { open, count, rows, expanded, read } = view;
  const watch = watched(view);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let current: AbortController | undefined;
    const stop = () => { current?.abort(); current = undefined; clearTimeout(timer); };
    const url = new URLSearchParams();
    if (open) url.set('panel', 'open');
    if (watch) for (const key of watch.split(',')) url.append('watch', key);
    const poll = async () => {
      if (!navigator.onLine || document.visibilityState === 'hidden') return;
      const request = current = new AbortController();
      const deadline = setTimeout(() => {
        if (current === request) { dispatch({ type: 'invalidate' }); request.abort(); }
      }, 3000);
      try {
        const response = await fetch(`/api/branch-activity?${url}`, { signal: request.signal, cache: 'no-store' });
        if (!response.ok) throw Error('branch_activity_unavailable');
        const data: Snapshot = await response.json();
        if (current === request && !request.signal.aborted) dispatch({ type: 'snapshot', open, watch, data });
      } catch {
        if (current === request) dispatch({ type: 'invalidate' });
      } finally {
        clearTimeout(deadline);
        if (current === request) timer = setTimeout(poll, open ? 1250 : 3000);
      }
    };
    const resume = () => {
      stop();
      if (!navigator.onLine || document.visibilityState === 'hidden') dispatch({ type: 'invalidate' });
      else void poll();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', resume);
    void poll();
    return () => {
      stop();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', resume);
    };
  }, [open, watch]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!event.composedPath().includes(anchor.current!)) dispatch({ type: 'panel' });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (anchor.current?.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        toggle.current?.focus({ preventScroll: true });
      }
      dispatch({ type: 'panel' });
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  const active = count !== null && count > 0;
  const atWatchLimit = watch.split(',').length >= 24;
  const runningRows = rows.filter(row => row.status === 'running').length;
  const label = `Branch 活动：${count === null ? '状态未确认' : `${count} 项运行中`}`;
  return <div className="branch-activity" ref={anchor}>
    <button ref={toggle} className="branch-toggle" type="button" aria-controls={panelId} aria-expanded={open} aria-label={label}
      title={label} data-state={active ? 'active' : count === null ? 'unknown' : 'idle'} onClick={() => dispatch({ type: 'panel' })}>
      <svg viewBox="0 0 20 20" width="19" height="19" aria-hidden="true">
        {count === null ? <path d="M5 10h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          : <><circle cx="10" cy="10" r="6.5" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" />
            {active && <path d="M6 10h2l1.2-2.5 1.6 5 1.2-2.5H14" fill="none" stroke="var(--selection)" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />}</>}
      </svg>
      {active && <span className="branch-badge" aria-hidden="true">{count}</span>}
    </button>
    <section id={panelId} className="branch-popover" aria-labelledby={`${panelId}-title`} hidden={!open}>
      <div className="branch-heading"><h2 id={`${panelId}-title`}>Branch 活动</h2>
        {count !== null && <span>{count} 项运行中</span>}</div>
      {count === null ? <p className="branch-empty" role="status">暂时无法确认任务活动，正在重新读取。</p>
        : !rows.length ? <p className="branch-empty" role="status">{count === 0 ? '当前没有运行中的任务。' : '正在读取运行任务…'}</p> : <ul className="branch-list">
          {rows.map(row => {
            const isOpen = expanded.includes(row.key), detail = `${panelId}-${row.key}`;
            return <li className="branch-row" key={row.key}>
              <button className="branch-disclosure" type="button" aria-controls={detail} aria-expanded={isOpen}
                disabled={!isOpen && row.status === 'running' && atWatchLimit} onClick={() => dispatch({ type: 'toggle', key: row.key })}>
                <span className="branch-chevron" aria-hidden="true" /><span className="branch-title" dir="auto">{row.title}</span>
                <span className="branch-status">{statusLabel[row.status]}</span>
              </button>
              <div id={detail} hidden={!isOpen} className="branch-detail">
                {!read.includes(row.key) ? '正在读取动态…' : row.update ? <>
                  <time dateTime={row.update.at}>{new Date(row.update.at).toLocaleString()}</time>
                  <p dir="auto">{row.update.text}</p>
                </> : '暂无已批准的任务动态。'}
              </div>
            </li>;
          })}
        </ul>}
      {count !== null && count > runningRows && rows.length > 0 && <p className="branch-empty">仅显示其中 {runningRows} 项运行任务。</p>}
      {atWatchLimit && <p className="branch-empty">一次最多跟踪 24 项任务。</p>}
    </section>
  </div>;
}
