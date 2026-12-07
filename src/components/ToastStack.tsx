import { Icon } from './Icon.tsx';
import { viewState } from '../editor/editor-view.ts';

const MAX_VISIBLE = 5;
const DURATIONS: Record<ToastKind, number> = { info: 3200, success: 3000, warning: 4500, danger: 6500 };

/** The kinds a toast can take. */
export type ToastKind = 'info' | 'success' | 'warning' | 'danger';

/** A toast the user can see. */
export interface ToastEntry {
  id: number;
  title: string;
  message: string;
  kind: ToastKind;
  lifespan: number;
  wide: boolean;
  progress: boolean;
  ratio: number | null;
  name?: string;
  stage?: string;
  closing?: boolean;
  timer?: number;
  fallback?: number;
  onCancel?: () => void;
}

/** What a caller can hand to `notify`. */
export interface ToastOptions {
  title: string;
  message?: string;
  kind?: ToastKind;
  duration?: number;
  wide?: boolean;
  progress?: boolean;
}

/** The fields a running toast can be updated with. */
export interface ToastPatch {
  stage?: string;
  name?: string;
  ratio?: number | null;
}

const entries = new Set<ToastEntry>();
const toasts = viewState<ToastEntry[]>([]);
let nextId = 0;

function publish() {
  toasts.set([...entries]);
}

function remove(entry: ToastEntry) {
  clearTimeout(entry.fallback);
  if (entries.delete(entry)) publish();
}

function dismiss(entry: ToastEntry) {
  if (entry.closing) return;
  clearTimeout(entry.timer);
  entry.closing = true;
  entry.fallback = setTimeout(() => remove(entry), 300);
  publish();
}

export function notify({ title, message = '', kind = 'info', duration, wide = false, progress = false }: ToastOptions) {
  const lifespan = duration ?? DURATIONS[kind] ?? DURATIONS.info;
  const entry: ToastEntry = { id: nextId++, title, message, kind, lifespan, wide, progress, ratio: null };
  entries.add(entry);
  for (const old of [...entries].filter(item => !item.closing).slice(0, -MAX_VISIBLE)) dismiss(old);
  if (lifespan > 0) entry.timer = setTimeout(() => dismiss(entry), lifespan);
  publish();
  return {
    update(patch: ToastPatch) {
      if (!progress || !entries.has(entry)) return;
      if (patch.stage !== undefined) entry.stage = patch.stage;
      if (patch.name !== undefined) entry.name = patch.name;
      if (patch.ratio !== undefined) entry.ratio = patch.ratio;
      publish();
    },
    close: () => dismiss(entry),
    set onCancel(action: () => void) { entry.onCancel = action; },
  };
}

export function ToastStack() {
  const items = toasts.useValue();
  return <div className="t-toast-stack" id="toast-stack" role="status" aria-live="polite">
    {items.map(entry => {
      const { id, title, message, kind, lifespan, wide, progress, ratio, name, stage, closing } = entry;
      return <div key={id} role={kind === 'danger' ? 'alert' : 'status'}
        className={`t-toast kind-${kind}${wide ? ' toast-wide' : ''}${!message && !progress ? ' toast-compact' : ''}${closing ? ' is-closing' : ''}`}
        onAnimationEnd={event => { if (closing && event.animationName.endsWith('toast-out')) remove(entry); }}>
        <div className="t-toast-row">
          <span className="t-toast-icon"><Icon name={kind === 'success' ? 'check' : kind === 'info' ? 'info' : 'circle-alert'} width={14} height={14} /></span>
          <div className="t-toast-content">
            <div className="t-toast-title">{title}</div>
            {message && <div className="t-toast-message">{message}</div>}
            {progress && <div className="toast-progress">
              <div className="toast-progress-meta"><span className="toast-progress-stage">{stage}</span><span className="toast-progress-name">{name}</span></div>
              <span className={`toast-progress-bar${ratio === null ? ' indeterminate' : ''}`}>
                <span className="toast-progress-fill" style={ratio === null ? undefined : { width: `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%` }} />
              </span>
            </div>}
          </div>
          <button type="button" className="t-toast-close" aria-label="关闭" onClick={() => { entry.onCancel?.(); dismiss(entry); }}><Icon name="x" width={12} height={12} /></button>
        </div>
        {lifespan > 0 && <span className="t-toast-progress" aria-hidden="true" style={{ animationDuration: `${lifespan}ms` }} />}
      </div>;
    })}
  </div>;
}
