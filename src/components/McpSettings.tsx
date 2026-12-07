import { useState } from 'react';
import type { ChangeEvent, FocusEvent, KeyboardEvent } from 'react';
import { desktop } from '../editor/desktop.ts';
import { actionsView, mcpView } from '../editor/editor-view.ts';
import { mcpPrompt } from '../editor/mcp-prompt.ts';
import mcpLimitSettings from '../mcp-limits.json';
import { toast } from '../ui/ui.ts';
import { Icon } from './Icon.tsx';

const defaultLimits = Object.fromEntries(Object.entries(mcpLimitSettings).map(([key, { default: value }]) => [key, value]));

function blurOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.blur();
}

export function McpSettings({ hidden }: { hidden: boolean }) {
  const mcp = mcpView.useValue();
  const actions = actionsView.useValue();
  const [port, setPort] = useState<string | null>(null);
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [localFeedback, setLocalFeedback] = useState<{ revision: number; error: boolean; message: string } | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const feedback = localFeedback?.revision === mcp.revision ? localFeedback : mcp.feedback;
  const description = copied === mcp.revision ? '已复制连接地址。' : mcp.description;

  function apply(update: Record<string, unknown>) {
    setLocalFeedback(null);
    setCopied(null);
    actions['mcp-settings']?.(update);
  }

  function applyPermission(event: ChangeEvent<HTMLInputElement | HTMLSelectElement>, update: Record<string, unknown>) {
    if (event.nativeEvent.isTrusted) apply(update);
  }

  function commitPort(event: FocusEvent<HTMLInputElement>) {
    if (port === null) return;
    setPort(null);
    const input = event.currentTarget;
    if (!input.validity.valid || !Number.isInteger(input.valueAsNumber)) {
      setLocalFeedback({ revision: mcp.revision, error: true, message: '本机端口需要是 1 到 65535 之间的整数。' });
    } else if (input.valueAsNumber !== mcp.port) apply({ port: input.valueAsNumber });
  }

  function commitLimit(event: FocusEvent<HTMLInputElement>, key: string) {
    if (!(key in limits)) return;
    setLimits({});
    const input = event.currentTarget;
    if (!input.validity.valid || !Number.isInteger(input.valueAsNumber)) {
      setLocalFeedback({ revision: mcp.revision, error: true, message: '调用超时与上限需要是范围内的整数。' });
    } else if (input.valueAsNumber !== (mcp.limits as Record<string, number>)?.[key]) apply({ limits: { ...(mcp.limits as Record<string, number>), [key]: input.valueAsNumber } });
  }

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(mcp.url);
      setCopied(mcp.revision);
    } catch (error) { toast(String(error), true); }
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(mcpPrompt(mcp.url));
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
    } catch (error) { toast(String(error), true); }
  }

  return <div className="st-inner" id="settings-mcp" role="tabpanel" data-panel="mcp" hidden={hidden}>
            <p className="notice" id="mcp-panel-status">{description}</p>
            <div className="field">
              <label htmlFor="mcp-address">Streamable HTTP 地址</label>
              <div className="slider-row">
                <input className="input mono" id="mcp-address" value={mcp.url} readOnly aria-label="Streamable HTTP 地址" />
                <button className="btn" id="copy-mcp" disabled={!mcp.online} onClick={copyAddress}><Icon name="copy" />复制地址</button>
              </div>
            </div>
            <div className="field">
              <button className="btn" id="copy-mcp-prompt" type="button" onClick={copyPrompt}><Icon name="copy" />{copiedPrompt ? '已复制提示词' : '复制提示词'}</button>
              <span className="hint">把这段提示词发给 AI 助手，它会自己把 MCP 客户端配置好。</span>
            </div>
            <form id="mcp-port-form" className="field" hidden={!desktop} onSubmit={event => event.preventDefault()}>
              <label htmlFor="mcp-port">本机端口</label>
              <div className="slider-row">
                <input className="input mono" id="mcp-port" type="number" min="1" max="65535" step="1" required disabled={!mcp.port || mcp.busy} value={port ?? mcp.port ?? ''} onChange={event => setPort(event.currentTarget.value)} onBlur={commitPort} onKeyDown={blurOnEnter} />
              </div>
              <span className="hint">修改后立即重启本机服务，并用新地址重新连接 MCP 客户端。</span>
            </form>
            <div className="field">
              <label htmlFor="mcp-access">访问权限</label>
              <select className="select" id="mcp-access" aria-describedby="mcp-access-note" value={mcp.access} disabled={!mcp.url || mcp.busy} onChange={event => applyPermission(event, { access: event.currentTarget.value })}>
                <option value="disabled">不允许</option><option value="read_only">只读</option><option value="read_write">读写</option>
              </select>
              <span className="hint" id="mcp-access-note">{mcp.accessNote}</span>
            </div>
            <div className="field">
              <div className="toggle-row">
                <label className="t-switch">
                  <input type="checkbox" id="mcp-allow-pack-import" aria-describedby="mcp-pack-import-note" checked={mcp.allowPackImport} disabled={!mcp.online || mcp.access !== 'read_write' || mcp.busy} onChange={event => applyPermission(event, { allowPackImport: event.currentTarget.checked })} />
                  <span className="t-switch-track"><span className="t-switch-thumb"></span></span>
                  <span className="t-switch-label">允许 MCP 导入资源包</span>
                </label>
              </div>
              <span className="hint" id="mcp-pack-import-note">读写模式下可临时授权添加全局资源包。重新打开编辑器后恢复关闭。</span>
            </div>
            <form id="mcp-limits-form" hidden={!desktop || !mcp.limits} onSubmit={event => event.preventDefault()}>
              <div className="st-group-title">调用超时与上限</div>
              <div id="mcp-limit-fields">{Object.entries(mcpLimitSettings).map(([key, { label, min, max }]) => <div className="field" key={key}>
                <label htmlFor={`mcp-limit-${key}`}>{label}</label>
                <input id={`mcp-limit-${key}`} className="input mono" type="number" min={min} max={max} step="1" required disabled={mcp.busy} value={limits[key] ?? (mcp.limits as Record<string, number>)?.[key] ?? ''} onChange={event => setLimits({ ...limits, [key]: event.currentTarget.value })} onBlur={event => commitLimit(event, key)} onKeyDown={blurOnEnter} />
              </div>)}</div>
              <button className="btn" id="mcp-reset-limits" type="button" disabled={mcp.busy} onClick={() => apply({ limits: defaultLimits })} style={{ margin: '4px 0 10px' }}><Icon name="refresh-cw" />恢复默认值</button>
              <p className="hint">修改后立即生效，新请求直接使用新的限制。若客户端缓存了工具参数，请重新连接。</p>
            </form>
            <p className={`hint${feedback?.error ? ' error' : ''}`} id="mcp-settings-result" role="status" hidden={!feedback}>{feedback?.message}</p>
          </div>;
}
