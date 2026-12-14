import { ApiError, errorMessage } from '../api';
import { Notice } from '../ui';

export type ProbeResponse = {
  ms?: number;
  workspace?: string | number;
  detail?: string;
};

export function ProbeFeedback({ result, error }: { result?: ProbeResponse; error: unknown }) {
  const payload = error instanceof ApiError ? error.payload : undefined;
  const ms = result?.ms ?? (typeof payload?.ms === 'number' ? payload.ms : undefined);
  const detail = result?.detail ?? (typeof payload?.detail === 'string' ? payload.detail : '');
  const message = [
    error ? `连通性测试失败，${errorMessage(error)}` : '连接成功',
    ms === undefined ? '' : `${ms} ms`,
    result?.workspace ? `团队 ${result.workspace}` : '',
    detail,
  ].filter(Boolean).join(' · ');

  return <div aria-live="polite" className="wrap-anywhere">
    {(error || result) ? <Notice tone={error ? 'danger' : 'success'}>{message}</Notice> : null}
  </div>;
}
