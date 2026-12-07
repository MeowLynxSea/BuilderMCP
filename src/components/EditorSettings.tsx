import { useState } from 'react';
import type { ChangeEvent } from 'react';
import { actionsView, BLOCK_COUNT_WARNING, editorSettingsView, languageView } from '../editor/editor-view.ts';
import { DEFAULT_BLOCK_LIMIT } from '../core/scene.ts';
import { MINECRAFT_RELEASES } from '../core/minecraft-versions.ts';
import { toast } from '../ui/ui.ts';
import { Icon } from './Icon.tsx';

export function EditorSettings({ hidden }: { hidden: boolean }) {
  const actions = actionsView.useValue();
  const settings = editorSettingsView.useValue();
  const language = languageView.useValue();
  const [draft, setLimit] = useState<string | number | null>(null);
  const limit = draft ?? settings.blockLimit;
  const over = Number(limit) > BLOCK_COUNT_WARNING;

  function updateLimit(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    if (input.validity.valid && Number.isSafeInteger(input.valueAsNumber)) {
      setLimit(null);
      actions['editor-settings']?.({ blockLimit: input.valueAsNumber });
    } else setLimit(input.value);
  }

  function restoreLimit() {
    if (draft === null) return;
    setLimit(null);
    toast('方块上限需要是非负整数。', true);
  }

  return <div className="st-inner" id="settings-editor" role="tabpanel" data-panel="editor" hidden={hidden}>
            <div className="st-group-title">常规</div>
            <div className="field">
              <label htmlFor="settings-language">方块语言</label>
              <select className="select" id="settings-language" value={language.locale} onChange={event => actions['block-language']?.(event.currentTarget.value)}>{language.options.map(({ value, text }) => <option key={value} value={value}>{text}</option>)}</select>
              <span className="hint">优先显示所选语言，缺失的译名使用英文。</span>
            </div>
            <div className="field">
              <label htmlFor="settings-minecraft-version">新建项目的 Java 版版本</label>
              <select className="select" id="settings-minecraft-version" value={settings.minecraftVersion} onChange={event => actions['editor-settings']?.({ minecraftVersion: event.currentTarget.value })}>
                <option value="">沿用当前项目（首次启动为 1.21.1）</option>
                {MINECRAFT_RELEASES.map(([version]) => <option key={version}>{version}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="settings-block-limit">每个场景的方块上限</label>
              <div className="slider-row">
                <input className="input mono" id="settings-block-limit" type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" required value={limit} onChange={updateLimit} onBlur={restoreLimit} aria-describedby={over ? 'settings-limit-note settings-limit-warning' : 'settings-limit-note'} />
                <button className="btn" id="reset-block-limit" type="button" onClick={() => { setLimit(null); actions['editor-settings']?.({ blockLimit: DEFAULT_BLOCK_LIMIT }); }}><Icon name="refresh-cw" />恢复默认</button>
              </div>
              <span className="hint" id="settings-limit-note">应用于所有标签页的手动编辑和 MCP 操作。</span>
              <span className="hint limit-warning" id="settings-limit-warning" role="status" hidden={!over}>超过 100 万方块时，编辑和渲染可能卡顿。</span>
            </div>
          </div>;
}
