import { useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';
import { accentHex, getAppearance, setAppearance, subscribe } from '../editor/appearance.ts';
import { desktop } from '../editor/desktop.ts';
import { notify } from './ToastStack.tsx';
import { Icon } from './Icon.tsx';

const activeClass = (name: string, active: boolean) => active ? `${name} active` : name;

/** A partial appearance update; matches `setAppearance` in `../editor/appearance.ts`. */
type AppearancePatch = { theme?: string; accent?: string; fontSize?: number; backgroundMode?: string; liveIntensity?: number; material?: string };

function Slider({ id, min, max, step, value, onChange, decrease, increase, minusId, plusId }: { id: string; min: number; max: number; step: number; value: number; onChange: (value: number) => void; decrease: string; increase: string; minusId?: string; plusId?: string }) {
  const at = Math.round((value - min) / (max - min) * 100);
  return <div className="slider-row">
    <button type="button" className="btn" id={minusId} disabled={value <= min} onClick={() => onChange(Math.max(min, value - step))} aria-label={decrease}><Icon name="minus" /></button>
    <input type="range" className="t-slider" id={id} min={min} max={max} step={step} value={value} onChange={event => onChange(event.currentTarget.valueAsNumber)} style={{ background: `linear-gradient(to right, var(--accent) ${at}%, var(--bg-sunken) ${at}%)` }} />
    <button type="button" className="btn" id={plusId} disabled={value >= max} onClick={() => onChange(Math.min(max, value + step))} aria-label={increase}><Icon name="plus" /></button>
  </div>;
}

function BackgroundMode({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (!desktop || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'none' : event.key === 'End' ? 'live' : value === 'none' ? 'live' : 'none';
    onChange(next);
    (event.currentTarget.querySelector(`[data-background="${next}"]`) as HTMLElement).focus();
  }
  return <div className="t-seg t-seg-full" id="background-mode" role="group" aria-label="窗口背景" onKeyDown={move}>
    <span className="t-seg-thumb" style={{ width: 'calc((100% - 4px) / 2)', transform: `translateX(${value === 'live' ? 100 : 0}%)` }} aria-hidden="true" />
    {['none', 'live'].map(mode => <button key={mode} type="button" className="t-seg-item" data-background={mode} aria-pressed={value === mode} tabIndex={value === mode || !desktop ? 0 : -1} disabled={mode === 'live' && !desktop} onClick={() => onChange(mode)}>{mode === 'live' ? '实时' : '无'}</button>)}
  </div>;
}

export function AppearanceSettings({ hidden }: { hidden: boolean }) {
  const { theme, accent, fontSize, backgroundMode, liveIntensity, material } = useSyncExternalStore(subscribe, getAppearance);
  const frosted = material === 'frosted';
  const customAccent = accent !== 'theme' && accentHex(accent);
  const color = !customAccent ? '#4c8dff' : accent.length === 4 ? '#' + [...accent.slice(1)].map(digit => digit.repeat(2)).join('') : accent;
  function change(patch: AppearancePatch) {
    try { setAppearance(patch); }
    catch (error) { notify({ title: '无法保存外观设置。', kind: 'danger', message: error instanceof Error ? error.message : String(error) }); }
  }
  return <div className="st-inner" id="settings-appearance" role="tabpanel" data-panel="appearance" hidden={hidden}>
            <div className="st-group-title">主题</div>
            <div className="theme-cards" id="theme-cards">
              <button type="button" className={activeClass('theme-card', theme === 'dark')} data-theme-id="dark" aria-pressed={theme === 'dark'} onClick={() => change({ theme: 'dark' })}><div className="preview" data-theme="dark"><span className="preview-prompt">/</span>方块工坊</div><div className="label">暗色</div></button>
              <button type="button" className={activeClass('theme-card', theme === 'light')} data-theme-id="light" aria-pressed={theme === 'light'} onClick={() => change({ theme: 'light' })}><div className="preview" data-theme="light"><span className="preview-prompt">/</span>方块工坊</div><div className="label">亮色</div></button>
              <button type="button" className={activeClass('theme-card', theme === 'midnight')} data-theme-id="midnight" aria-pressed={theme === 'midnight'} onClick={() => change({ theme: 'midnight' })}><div className="preview" data-theme="midnight"><span className="preview-prompt">/</span>方块工坊</div><div className="label">午夜黑</div></button>
              <button type="button" className={activeClass('theme-card', theme === 'sepia')} data-theme-id="sepia" aria-pressed={theme === 'sepia'} onClick={() => change({ theme: 'sepia' })}><div className="preview" data-theme="sepia"><span className="preview-prompt">/</span>方块工坊</div><div className="label">暖纸</div></button>
            </div>
            <div className="field">
              <label htmlFor="settings-font-size" className="t-num" id="font-size-label">界面字号：{fontSize}</label>
              <Slider id="settings-font-size" minusId="font-size-minus" plusId="font-size-plus" min={12} max={20} step={1} value={fontSize} onChange={fontSize => change({ fontSize })} decrease="减小界面字号" increase="增大界面字号" />
              <span className="hint">界面基准字号，菜单、面板与对话框随之缩放。</span>
            </div>

            <div className="st-group-title">强调色</div>
            <div className="field">
              <div className="accent-swatches" id="accent-swatches">
                <button type="button" className={activeClass('swatch swatch-theme', accent === 'theme')} data-accent="theme" aria-pressed={accent === 'theme'} onClick={() => change({ accent: 'theme' })} title="跟随主题" aria-label="跟随主题"></button>
                <button type="button" className={activeClass('swatch', accent === '#4c8dff')} data-accent="#4c8dff" aria-pressed={accent === '#4c8dff'} onClick={() => change({ accent: '#4c8dff' })} style={{ background: '#4c8dff' }} title="蓝色" aria-label="蓝色"></button>
                <button type="button" className={activeClass('swatch', accent === '#9a6bff')} data-accent="#9a6bff" aria-pressed={accent === '#9a6bff'} onClick={() => change({ accent: '#9a6bff' })} style={{ background: '#9a6bff' }} title="紫色" aria-label="紫色"></button>
                <button type="button" className={activeClass('swatch', accent === '#f26d9e')} data-accent="#f26d9e" aria-pressed={accent === '#f26d9e'} onClick={() => change({ accent: '#f26d9e' })} style={{ background: '#f26d9e' }} title="粉色" aria-label="粉色"></button>
                <button type="button" className={activeClass('swatch', accent === '#e5534b')} data-accent="#e5534b" aria-pressed={accent === '#e5534b'} onClick={() => change({ accent: '#e5534b' })} style={{ background: '#e5534b' }} title="红色" aria-label="红色"></button>
                <button type="button" className={activeClass('swatch', accent === '#f08c2e')} data-accent="#f08c2e" aria-pressed={accent === '#f08c2e'} onClick={() => change({ accent: '#f08c2e' })} style={{ background: '#f08c2e' }} title="橙色" aria-label="橙色"></button>
                <button type="button" className={activeClass('swatch', accent === '#d9a13b')} data-accent="#d9a13b" aria-pressed={accent === '#d9a13b'} onClick={() => change({ accent: '#d9a13b' })} style={{ background: '#d9a13b' }} title="黄色" aria-label="黄色"></button>
                <button type="button" className={activeClass('swatch', accent === '#3fb27f')} data-accent="#3fb27f" aria-pressed={accent === '#3fb27f'} onClick={() => change({ accent: '#3fb27f' })} style={{ background: '#3fb27f' }} title="绿色" aria-label="绿色"></button>
                <button type="button" className={activeClass('swatch', accent === '#2bb3a8')} data-accent="#2bb3a8" aria-pressed={accent === '#2bb3a8'} onClick={() => change({ accent: '#2bb3a8' })} style={{ background: '#2bb3a8' }} title="青色" aria-label="青色"></button>
                <input type="color" className={activeClass('swatch swatch-custom', customAccent)} id="accent-custom" value={color} onChange={event => change({ accent: event.currentTarget.value })} title="自定义强调色" aria-label="自定义强调色" />
              </div>
              <span className="hint">主按钮、开关与选中工具使用强调色，其余保持中性。</span>
            </div>

            <div className="st-group-title">窗口背景</div>
            <div className="field">
              <BackgroundMode value={backgroundMode} onChange={backgroundMode => change({ backgroundMode })} />
              <span className="hint">「实时」用系统模糊透出窗口后面的内容，浓度可调；不支持的系统自动保持纯色。</span>
            </div>
            <div className="field" id="background-live-fields" hidden={backgroundMode !== 'live'}>
              <label htmlFor="settings-live-intensity" className="t-num" id="live-intensity-label">模糊浓度：{liveIntensity}</label>
              <Slider id="settings-live-intensity" min={30} max={100} step={5} value={liveIntensity} onChange={liveIntensity => change({ liveIntensity })} decrease="降低模糊浓度" increase="提高模糊浓度" />
              <span className="hint">浓度越低，窗口后面的桌面越明显。</span>
            </div>

            <div className="st-group-title">材质</div>
            <div className="field">
              <div className="toggle-row">
                <label className="t-switch">
                  <input type="checkbox" id="settings-material" checked={frosted} onChange={event => change({ material: event.currentTarget.checked ? 'frosted' : 'none' })} />
                  <span className="t-switch-track"><span className="t-switch-thumb"></span></span>
                  <span className="t-switch-label" id="material-label">磨砂：{frosted ? '开' : '关'}</span>
                </label>
              </div>
              <span className="hint">菜单、对话框、Toast 与画布浮层转为半透明磨砂玻璃；窗口框的磨砂依赖系统材质。</span>
            </div>
          </div>;
}
