import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { subscribe } from '../editor/appearance.ts';
import { onboardingView, preferencesView, actionsView } from '../editor/editor-view.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { EditorSettings } from './EditorSettings.tsx';
import { LanguageSettings } from './LanguageSettings.tsx';
import { McpSettings } from './McpSettings.tsx';
import appIcon from '../assets/builder-icon.svg?no-inline';
import { Icon } from './Icon.tsx';

const categories = [
  ['appearance', 'palette', '外观'], ['language', 'languages', '语言'], ['editor', 'boxes', '编辑器'], ['mcp', 'plug', 'MCP'],
  ['shortcuts', 'keyboard', '快捷键'], ['guide', 'circle-help', '引导'], ['about', 'info', '关于'],
];

export function PreferencesDialog() {
  const { category, open, revision } = preferencesView.useValue();
  const onboarding = onboardingView.useValue();
  const actions = actionsView.useValue();
  const nav = useRef<HTMLDivElement | null>(null);
  const indicator = useRef<HTMLSpanElement | null>(null);
  function selectCategory(id: string) {
    preferencesView.patch({ category: id });
  }
  useLayoutEffect(() => {
    if (!open) return;
    function position() {
      const item = nav.current!.querySelector('[aria-selected="true"]') as HTMLElement;
      indicator.current!.style.transform = `translateY(${item.offsetTop}px)`;
      indicator.current!.style.height = `${item.offsetHeight}px`;
      item.scrollIntoView({ block: 'nearest' });
    }
    position();
    const frame = requestAnimationFrame(() => nav.current!.classList.add('t-ready'));
    const unsubscribe = subscribe(position);
    return () => { cancelAnimationFrame(frame); unsubscribe(); };
  }, [category, open, revision]);

  function move(event: KeyboardEvent<HTMLDivElement>) {
    const index = categories.findIndex(([id]) => id === (event.target as HTMLElement).dataset.category);
    if (index < 0) return;
    const last = categories.length - 1;
    const offsets: Record<string, number> = { ArrowUp: Math.max(0, index - 1), ArrowLeft: Math.max(0, index - 1), ArrowDown: Math.min(last, index + 1), ArrowRight: Math.min(last, index + 1), Home: 0, End: last };
    const next = offsets[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const [id] = categories[next];
    selectCategory(id);
    (nav.current!.querySelector(`[data-category="${id}"]`) as HTMLElement).focus();
  }

  return (
    <dialog id="app-settings-dialog" className="dlg-card st-card" aria-labelledby="app-settings-title" onClose={() => preferencesView.patch({ open: false })}>
      <div className="dlg-header"><h2 id="app-settings-title">偏好设置</h2><button className="icon-btn" type="button" data-close aria-label="关闭"><Icon name="x" /></button></div>
      <div className="dlg-body st-layout">
        <nav className="st-nav" aria-label="设置分类">
          <div className="st-nav-list" id="settings-nav" ref={nav} onKeyDown={move} role="tablist" aria-orientation="vertical">
            <span ref={indicator} className="st-nav-indicator" aria-hidden="true" />
            {categories.map(([id, icon, label]) => <button key={id} className={`st-nav-item${category === id ? ' active' : ''}`} role="tab" data-category={id} aria-selected={category === id} aria-controls={`settings-${id}`} tabIndex={category === id ? 0 : -1} onClick={() => selectCategory(id)}><Icon name={icon} />{label}</button>)}
          </div>
        </nav>
        <div className="st-body">
          <AppearanceSettings hidden={category !== 'appearance'} />
          <LanguageSettings hidden={category !== 'language'} />

          <EditorSettings hidden={category !== 'editor'} />
          <McpSettings hidden={category !== 'mcp'} />

          <div className="st-inner" id="settings-shortcuts" role="tabpanel" data-panel="shortcuts" hidden={category !== 'shortcuts'}>
            <div className="st-group-title">操作快捷键</div>
            <div className="row-table">
              <div className="row-item"><span className="row-label">选择 / 多选</span><span className="row-keys"><kbd className="key">V</kbd><kbd className="key">Shift</kbd> + 点击</span></div>
              <div className="row-item"><span className="row-label">放置 / 替换 / 擦除 / 吸取</span><span className="row-keys"><kbd className="key">P</kbd><kbd className="key">R</kbd><kbd className="key">E</kbd><kbd className="key">I</kbd></span></div>
              <div className="row-item"><span className="row-label">吸取 / 旋转视角</span><span className="row-keys">中键单击 / 拖动</span></div>
              <div className="row-item"><span className="row-label">无中键时旋转</span><span className="row-keys">双指滑动 / Alt 或 Option + 主键拖动</span></div>
              <div className="row-item"><span className="row-label">缩放视图</span><span className="row-keys">双指捏合 / 鼠标滚轮</span></div>
              <div className="row-item"><span className="row-label">移动镜头</span><span className="row-keys"><kbd className="key">W</kbd><kbd className="key">A</kbd><kbd className="key">S</kbd><kbd className="key">D</kbd> / <kbd className="key">↑</kbd><kbd className="key">←</kbd><kbd className="key">↓</kbd><kbd className="key">→</kbd></span></div>
              <div className="row-item"><span className="row-label">升 / 降镜头</span><span className="row-keys"><kbd className="key">空格</kbd> / <kbd className="key">Shift</kbd></span></div>
              <div className="row-item"><span className="row-label">框选 / 批量放置</span><span className="row-keys"><kbd className="key">B</kbd><kbd className="key">G</kbd></span></div>
              <div className="row-item"><span className="row-label">剖切平面</span><span className="row-keys"><kbd className="key">X</kbd> · 拖箭头移动 · 拖圆球旋转</span></div>
              <div className="row-item"><span className="row-label">复制 / 粘贴选区</span><span className="row-keys"><kbd className="key">Ctrl+C</kbd><kbd className="key">Ctrl+V</kbd></span></div>
              <div className="row-item"><span className="row-label">全选 / 删除选区</span><span className="row-keys"><kbd className="key">Ctrl+A</kbd><kbd className="key">Del</kbd></span></div>
              <div className="row-item"><span className="row-label">聚焦 / 搜索</span><span className="row-keys"><kbd className="key">F</kbd><kbd className="key">/</kbd></span></div>
              <div className="row-item"><span className="row-label">撤销</span><span className="row-keys"><kbd className="key">Ctrl+Z</kbd></span></div>
              <div className="row-item"><span className="row-label">重做</span><span className="row-keys"><kbd className="key">Ctrl+Y</kbd><kbd className="key">Ctrl+Shift+Z</kbd></span></div>
              <div className="row-item"><span className="row-label">新建 / 打开 / 关闭标签页</span><span className="row-keys"><kbd className="key">Ctrl+N</kbd><kbd className="key">Ctrl+O</kbd><kbd className="key">Ctrl+W</kbd></span></div>
              <div className="row-item"><span className="row-label">保存 / 导出</span><span className="row-keys"><kbd className="key">Ctrl+S</kbd><kbd className="key">Ctrl+Shift+E</kbd></span></div>
              <div className="row-item"><span className="row-label">偏好设置</span><span className="row-keys"><kbd className="key">Ctrl+,</kbd></span></div>
              <div className="row-item"><span className="row-label">资源包管理 / MCP 设置</span><span className="row-keys"><kbd className="key">Ctrl+Shift+P</kbd><kbd className="key">Ctrl+Shift+M</kbd></span></div>
            </div>
          </div>

          <div className="st-inner" id="settings-guide" role="tabpanel" data-panel="guide" hidden={category !== 'guide'}>
            <div className="st-group-title">界面引导</div>
            <p className="notice">引导会依次讲一遍标题栏、方块库、工具栏、三维视图、检查器、状态栏和 MCP 协作，看完就能直接上手。</p>
            <div className="field">
              <button className="btn" id="restart-onboarding" type="button" onClick={() => actions['onboarding-start']?.()}><Icon name="circle-help" />重新查看引导</button>
              <span className="hint">随时重看一遍界面导览，看完自动关闭。</span>
            </div>
            <div className="field">
              <div className="toggle-row">
                <label className="t-switch">
                  <input type="checkbox" id="settings-onboarding-auto" checked={onboarding.auto} onChange={event => actions['onboarding-auto']?.(event.currentTarget.checked)} />
                  <span className="t-switch-track"><span className="t-switch-thumb"></span></span>
                  <span className="t-switch-label">启动时自动显示引导</span>
                </label>
              </div>
              <span className="hint">打开后每次启动都会走一遍；关着就只在第一次启动时显示。</span>
            </div>
          </div>

          <div className="st-inner" id="settings-about" role="tabpanel" data-panel="about" hidden={category !== 'about'}>
            <div className="about-hero">
              <img className="about-hero-icon" src={appIcon} alt="" />
              <div><div className="about-hero-name">方块工坊 · Builder MCP</div><p>版本 <span className="t-num">{__BUILDER_MCP_VERSION__}</span></p></div>
            </div>
            <p className="notice" style={{ marginTop: '12px' }}>面向 Minecraft 的建筑编辑器，内置本机 MCP 服务，让 AI 助手与你在同一个场景里搭建、检查并导出建筑。</p>
          </div>
        </div>
      </div>
      <div className="dlg-footer">
        <button className="btn btn-primary" type="button" data-close>完成</button>
      </div>
    </dialog>
  );
}
