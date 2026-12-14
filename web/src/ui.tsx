import { AlertCircle, Check, Info, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, PropsWithChildren, ReactNode } from 'react';
import { errorMessage } from './api';

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export function PageHeader({ title, description, children }: PropsWithChildren<{ title: string; description?: ReactNode }>) {
  return <header className="page-header">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {children && <div className="actions">{children}</div>}
  </header>;
}

export function Panel({ title, actions, className = '', children }: PropsWithChildren<{ title?: ReactNode; actions?: ReactNode; className?: string }>) {
  return <section className={`panel ${className}`}>
    {(title || actions) && <header className="panel-header">{title && <h2>{title}</h2>}{actions}</header>}
    {children}
  </section>;
}

export function Button({ variant = 'secondary', type = 'button', className = '', loading = false, loadingLabel, disabled, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'quiet'; loading?: boolean; loadingLabel?: ReactNode;
}) {
  return <button {...props} type={type} className={`button button-${variant} ${className}`} disabled={disabled || loading} aria-busy={loading || props['aria-busy']}>
    {loading ? <><LoaderCircle size={15} className="shrink-0 motion-safe:animate-spin" aria-hidden="true" />{loadingLabel ?? children}</> : children}
  </button>;
}

export function RefreshButton({ children = '刷新', disabled, loadingLabel = '刷新中…', onRefresh }: PropsWithChildren<{
  disabled?: boolean; loadingLabel?: string; onRefresh: () => Promise<unknown>;
}>) {
  const [loading, setLoading] = useState(false);
  const notify = useFeedback();
  async function refresh() {
    setLoading(true);
    try {
      await onRefresh();
    } catch (error) {
      notify(errorMessage(error), 'danger');
    } finally {
      setLoading(false);
    }
  }
  return <Button disabled={disabled} loading={loading} loadingLabel={loadingLabel} onClick={() => void refresh()}>
    <RefreshCw size={15} aria-hidden="true" />{children}
  </Button>;
}

export function Badge({ tone = 'neutral', children }: PropsWithChildren<{ tone?: Tone }>) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Notice({ tone = 'info', children }: PropsWithChildren<{ tone?: Tone }>) {
  const Icon = tone === 'success' ? Check : tone === 'warning' || tone === 'danger' ? AlertCircle : Info;
  return <div className={`notice badge-${tone}`} role={tone === 'danger' ? 'alert' : undefined}><Icon size={17} aria-hidden="true" /><div>{children}</div></div>;
}

export function Empty({ children }: PropsWithChildren) {
  return <div className="empty-state">{children}</div>;
}

export function Loading({ children }: PropsWithChildren) {
  return <div className="empty-state flex items-center justify-center gap-2" role="status">
    <LoaderCircle size={17} className="shrink-0 text-accent motion-safe:animate-spin" aria-hidden="true" />{children}
  </div>;
}

type Feedback = { message: string; tone: Tone };
const FeedbackState = createContext<Feedback | undefined>(undefined);

function FeedbackMessage({ className }: { className: string }) {
  const feedback = useContext(FeedbackState);
  return <div className={className} aria-live="polite">{feedback && <Notice tone={feedback.tone}>{feedback.message}</Notice>}</div>;
}

export function Dialog({ title, children, onClose, drawer }: PropsWithChildren<{ title: string; onClose: () => void; drawer?: boolean }>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby={titleId} className={`dialog ${drawer ? 'drawer' : ''}`}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dialog-inner">
      <header className="dialog-header"><h2 id={titleId}>{title}</h2><Button variant="quiet" onClick={onClose} aria-label="关闭"><X size={19} aria-hidden="true" /></Button></header>
      <div className="dialog-content">{children}</div>
    </div>
    <FeedbackMessage className="dialog-feedback" />
  </dialog>;
}

const FeedbackContext = createContext<(message: string, tone?: Tone) => void>(() => {});

export function FeedbackProvider({ children }: PropsWithChildren) {
  const [feedback, setFeedback] = useState<Feedback>();
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((message: string, tone: Tone = 'info') => {
    clearTimeout(timeout.current);
    setFeedback({ message, tone });
    timeout.current = setTimeout(() => setFeedback(undefined), tone === 'danger' ? 7500 : 4500);
  }, []);
  useEffect(() => () => clearTimeout(timeout.current), []);
  return <FeedbackContext.Provider value={notify}><FeedbackState.Provider value={feedback}>
    {children}<FeedbackMessage className="feedback" />
  </FeedbackState.Provider></FeedbackContext.Provider>;
}

export function useFeedback() {
  return useContext(FeedbackContext);
}
