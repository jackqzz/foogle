import { useMutation } from '@tanstack/react-query';
import type { ChangeEvent } from 'react';
import { api } from '../api';
import { Button, Panel } from '../ui';
import { ProbeFeedback } from './ProbeFeedback';
import type { ProbeResponse } from './ProbeFeedback';
import type { SettingsFields } from './settingsModel';

type PushTextField = 'matrixrouterBaseUrl' | 'matrixrouterToken' | 'matrixrouterGroup' |
  'bykeyBaseUrl' | 'bykeyUsername' | 'bykeyPassword' | 'bykeyBatch';

export function PushTargetsSettings({ form, update }: {
  form: SettingsFields;
  update: <K extends keyof SettingsFields>(key: K, value: SettingsFields[K]) => void;
}) {
  const matrixRouter = useMutation({
    gcTime: 0,
    mutationFn: (body: { baseUrl: string; token: string }) =>
      api<ProbeResponse>('/api/push/probe', { method: 'POST', body: { target: 'matrixrouter', ...body } }),
  });
  const byKey = useMutation({
    gcTime: 0,
    mutationFn: (body: { baseUrl: string; username: string; password: string }) =>
      api<ProbeResponse>('/api/push/probe', { method: 'POST', body: { target: 'bykey', type: 'agyopen', ...body } }),
  });

  function input(name: PushTextField, reset?: () => void) {
    return {
      value: form[name],
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        update(name, event.currentTarget.value);
        reset?.();
      },
    };
  }

  return <Panel title="账号推送目标">
    <p className="px-4 pt-4 text-xs leading-relaxed text-muted">
      掩码表示凭据已保存。输入新值后保存即可替换，清空后保存即可移除。测试时空白和掩码均使用已保存的凭据。
    </p>
    <div className="grid gap-4 p-4 xl:grid-cols-2">
      <fieldset className="grid min-w-0 content-start gap-3 rounded-lg border border-line p-4 pt-2" disabled={matrixRouter.isPending}>
        <legend className="px-1 text-sm font-semibold">MatrixRouter</legend>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.matrixrouterEnabled}
          onChange={(event) => update('matrixrouterEnabled', event.currentTarget.checked)} />启用 MatrixRouter</label>
        <label>MatrixRouter API 地址<input className="field" placeholder="https://matrixrouter.ai/sd2"
          {...input('matrixrouterBaseUrl', matrixRouter.reset)} /></label>
        <label>MatrixRouter Admin Token<input type="password" autoComplete="new-password" className="field"
          {...input('matrixrouterToken', matrixRouter.reset)} /></label>
        <label>MatrixRouter 渠道分组<select className="field" {...input('matrixrouterGroup')}>
          {form.matrixrouterGroup !== 'shared' && form.matrixrouterGroup !== 'private' && <option value={form.matrixrouterGroup}>{form.matrixrouterGroup}</option>}
          <option value="shared">shared</option><option value="private">private</option>
        </select></label>
        <Button className="justify-self-start" onClick={() => matrixRouter.mutate({
          baseUrl: form.matrixrouterBaseUrl.trim(), token: form.matrixrouterToken.trim(),
        })} loading={matrixRouter.isPending} loadingLabel="测试中…">测试 MatrixRouter 连通性</Button>
        <ProbeFeedback result={matrixRouter.data} error={matrixRouter.error} />
      </fieldset>

      <fieldset className="grid min-w-0 content-start gap-3 rounded-lg border border-line p-4 pt-2" disabled={byKey.isPending}>
        <legend className="px-1 text-sm font-semibold">ByKey</legend>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.bykeyEnabled}
          onChange={(event) => update('bykeyEnabled', event.currentTarget.checked)} />启用 ByKey</label>
        <label>ByKey API 地址<input className="field" placeholder="https://agy.bykey.ai"
          {...input('bykeyBaseUrl', byKey.reset)} /></label>
        <label>ByKey 用户名<input className="field" autoComplete="off"
          {...input('bykeyUsername', byKey.reset)} /></label>
        <label>ByKey 密码<input type="password" autoComplete="new-password" className="field"
          {...input('bykeyPassword', byKey.reset)} /></label>
        <label>ByKey 录入批次<input className="field" placeholder="留空使用首个批次" {...input('bykeyBatch')} /></label>
        <Button className="justify-self-start" onClick={() => byKey.mutate({
          baseUrl: form.bykeyBaseUrl.trim(), username: form.bykeyUsername.trim(), password: form.bykeyPassword.trim(),
        })} loading={byKey.isPending} loadingLabel="测试中…">测试 ByKey 连通性</Button>
        <ProbeFeedback result={byKey.data} error={byKey.error} />
      </fieldset>
    </div>
  </Panel>;
}
