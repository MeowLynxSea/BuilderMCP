import { Icon } from './Icon.tsx';
import { actionsView, sceneView, sectionView } from '../editor/editor-view.ts';
import { sectionDirection, sectionNormalComponents } from '../rendering/section-plane.ts';

type SectionPatch = Partial<{
  enabled: boolean; azimuth: number; elevation: number; offset: number; hidePositive: boolean; gridOpacity: number;
}>;

function Row({ id, label, min, max, step, value, unit, format, onChange }: {
  id: string; label: string; min: number; max: number; step: number; value: number; unit: string;
  format?: (value: number) => string;
  onChange: (value: number) => void;
}) {
  // 拖三维手柄会得到一串小数，这里按步长对齐，标签才不会是长串数字。
  const snapped = Math.min(max, Math.max(min, Math.round(value / step) * step));
  const at = (snapped - min) / (max - min) * 100;
  const text = format ? format(snapped) : Number.isInteger(step) ? String(Math.round(snapped)) : snapped.toFixed(1);
  return (
    <label className="section-row" htmlFor={id}>
      <span className="section-row-label">{label}</span>
      <input type="range" className="t-slider" id={id} min={min} max={max} step={step} value={snapped}
        onChange={event => onChange(event.currentTarget.valueAsNumber)}
        style={{ background: `linear-gradient(to right, var(--accent) ${at}%, var(--bg-sunken) ${at}%)` }} />
      <span className="section-row-value">{text}{unit}</span>
    </label>
  );
}

/** The side of the plane that gets hidden, named after the direction it points at. */
function hiddenSide(azimuth: number, elevation: number, hidePositive: boolean) {
  return hidePositive
    ? sectionDirection(azimuth, elevation)
    : sectionDirection((azimuth + 180) % 360, -elevation);
}

/** The panel that drives the section plane: which half to hide, how it is placed. */
export function SectionPanel() {
  const section = sectionView.useValue();
  const scene = sceneView.useValue();
  const actions = actionsView.useValue();
  if (!section.enabled) return null;
  const set = (patch: SectionPatch) => actions['section-set']?.(patch);
  const [nx, ny, nz] = sectionNormalComponents(section.azimuth, section.elevation);
  const bounds = scene.bounds;
  // 剖面沿着法线滑动的范围：建筑在法线方向上的投影。
  let min = -128, max = 128;
  if (bounds) {
    const center = bounds.min.map((n, i) => n + bounds.size[i] / 2);
    const middle = nx * center[0] + ny * center[1] + nz * center[2];
    const extent = Math.abs(nx) * bounds.size[0] / 2 + Math.abs(ny) * bounds.size[1] / 2 + Math.abs(nz) * bounds.size[2] / 2;
    min = middle - extent - 1;
    max = middle + extent + 1;
  }
  return (
    <div className="section-panel" role="group" aria-label="剖切平面">
      <div className="section-panel-head">
        <span className="section-panel-title"><Icon name="square-scissors" />剖切平面</span>
        <button type="button" className="icon-btn" id="section-close" onClick={() => actions['section-toggle']?.()}
          aria-label="关闭剖切平面" title="关闭剖切平面 (X)"><Icon name="x" /></button>
      </div>
      <div className="section-row">
        <span className="section-row-label">隐藏</span>
        <span className="section-row-value">{hiddenSide(section.azimuth, section.elevation, section.hidePositive)}侧</span>
        <button type="button" className="btn btn-sm" id="section-flip" onClick={() => actions['section-flip']?.()}
          title="切换隐藏哪一半" aria-label="切换隐藏哪一半">翻转</button>
      </div>
      <div className="section-row">
        <span className="section-row-label">朝向</span>
        <div className="t-seg t-seg-full section-presets" role="group" aria-label="剖切朝向">
          <button type="button" className="t-seg-item" aria-pressed={section.elevation === 90 && section.azimuth === 0}
            onClick={() => actions['section-preset']?.('horizontal')}>水平</button>
          <button type="button" className="t-seg-item" aria-pressed={section.elevation === 0 && section.azimuth === 90}
            onClick={() => actions['section-preset']?.('x')}>东西</button>
          <button type="button" className="t-seg-item" aria-pressed={section.elevation === 0 && section.azimuth === 0}
            onClick={() => actions['section-preset']?.('z')}>南北</button>
        </div>
      </div>
      <Row id="section-azimuth" label="方位" min={0} max={360} step={1} value={section.azimuth} unit="°"
        onChange={azimuth => set({ azimuth })} />
      <Row id="section-elevation" label="仰角" min={-90} max={90} step={1} value={section.elevation} unit="°"
        onChange={elevation => set({ elevation })} />
      <Row id="section-offset" label="位置" min={min} max={max} step={0.5} value={section.offset} unit=""
        onChange={offset => set({ offset })} />
      <Row id="section-grid" label="网格" min={0} max={1} step={0.05} value={section.gridOpacity} unit=""
        format={value => `${Math.round(value * 100)}%`}
        onChange={gridOpacity => set({ gridOpacity })} />
      <button type="button" className="btn btn-sm section-center" id="section-center" onClick={() => actions['section-center']?.()}>
        移到建筑中心
      </button>
      <p className="section-hint">拖动视图里的箭头可沿法线移动剖面，拖动圆球可旋转朝向。</p>
    </div>
  );
}
