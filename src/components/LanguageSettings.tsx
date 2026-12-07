import { actionsView, languageView } from '../editor/editor-view.ts';

export function LanguageSettings({ hidden }: { hidden: boolean }) {
  const actions = actionsView.useValue();
  const language = languageView.useValue();
  return <div className="st-inner" id="settings-language" role="tabpanel" data-panel="language" hidden={hidden}>
            <div className="st-group-title">方块语言</div>
            <div className="field">
              <label htmlFor="settings-block-language">方块名称语言</label>
              <select className="select" id="settings-block-language" value={language.locale} aria-busy={language.busy || undefined} onChange={event => actions['block-language']?.(event.currentTarget.value)}>{language.options.map(({ value, text }) => <option key={value} value={value}>{text}</option>)}</select>
              <span className="hint">方块库、检查器与状态栏中的方块名称使用所选语言，缺失的译名回退到英文。</span>
              <span className="hint">Minecraft 官方译名按需下载，下载期间会显示忙碌状态。</span>
            </div>
          </div>;
}
