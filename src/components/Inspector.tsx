import type { FormEvent } from 'react';
import { actionsView, BLOCK_COUNT_WARNING, replayView, sceneView } from '../editor/editor-view.ts';
import { MAX_COORDINATE } from '../core/scene.ts';
import { BlockEntityFields } from './BlockEntityFields.tsx';
import { Icon } from './Icon.tsx';
import { ModelHierarchy } from './ModelHierarchy.tsx';
import { SelectionProperties } from './SelectionProperties.tsx';

export function Inspector() {
  const scene = sceneView.useValue();
  const actions = actionsView.useValue();
  const { locked } = replayView.useValue();
  const bounds = scene.selectionBounds;
  function transform(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const axes = ['X', 'Y', 'Z'];
    actions.transform?.({ origin: axes.map(axis => Number(data.get(`origin-${axis}`))), size: axes.map(axis => Number(data.get(`size-${axis}`))) });
  }
  return (
      <aside className="inspector" aria-label="检查器" inert={locked}>
        <div className="inspector-scroll">
          <SelectionProperties />
          <section className="inspector-section selection-section" id="selection-section" hidden={!scene.selectionCount}>
            <div className="section-heading"><h3 className="st-group-title"><Icon name="scan-line" />选区变换</h3><span className="t-badge t-num" id="selection-count">{scene.selectionCount.toLocaleString()}</span></div>
            <form id="transform" className="transform" key={bounds ? [...bounds.min, ...bounds.size].join(',') : 'empty'} onSubmit={transform}>
              <fieldset><legend>原点</legend><AxisInputs name="origin" min={-MAX_COORDINATE} values={bounds?.min} /></fieldset>
              <fieldset><legend>尺寸</legend><AxisInputs name="size" min={1} values={bounds?.size} /></fieldset>
              <button type="submit" className="btn full"><Icon name="move-3d" />应用移动和缩放</button>
              <div className="transform-row"><button type="button" className="btn" onClick={() => actions.transform?.({ rotation: -90 })} title="逆时针转 90°"><Icon name="rotate-ccw" />−90°</button><button type="button" className="btn" onClick={() => actions.transform?.({ rotation: 90 })} title="顺时针转 90°"><Icon name="rotate-cw" />90°</button></div>
              <button type="button" className="btn btn-danger" id="delete-selection" onClick={() => actions['delete-selection']?.()} disabled={!scene.selectionCount} title="删除选区 (Delete)"><Icon name="trash-2" />删除</button>
            </form>
          </section>
          <BlockEntityFields />
          <ModelHierarchy />
          <section className="inspector-section scene-section">
            <div className="section-heading"><h3 className="st-group-title"><Icon name="layers" />场景</h3><button className="icon-btn icon-btn-sm" id="scene-settings" onClick={() => actions['scene-settings']?.()} title="项目设置" aria-label="项目设置"><Icon name="settings-2" /></button></div>
            <dl className="scene-stats">
              <div className="stat stat-lead"><dt>方块总数</dt><dd id="scene-count">{scene.count.toLocaleString()}</dd></div>
              <div className="stat"><dt>方块上限</dt><dd id="scene-block-limit">{scene.blockLimit.toLocaleString()}</dd></div>
              <div className="stat"><dt>包围盒尺寸</dt><dd id="scene-bounds">{scene.bounds?.size.join(' × ') ?? '—'}</dd></div>
              <div className="stat"><dt>Java 版导出版本</dt><dd id="minecraft-version">{scene.version}</dd></div>
            </dl>
            <p className="setting-note limit-warning scene-warning" id="scene-limit-warning" role="status" hidden={scene.count <= scene.blockLimit}>已超过方块上限。可删除方块或进行不增加总数的编辑。</p>
            <p className="setting-note limit-warning scene-warning" id="scene-performance-warning" role="status" hidden={scene.count <= BLOCK_COUNT_WARNING}>场景超过 100 万方块，编辑和渲染可能卡顿。</p>
          </section>
        </div>
      </aside>
  );
}

function AxisInputs({ name, min, values }: { name: string; min: number; values?: number[] }) {
  return <div className="axis-inputs">
    {['X', 'Y', 'Z'].map((axis, index) => <label key={axis}><span>{axis}</span>
      <input name={`${name}-${axis}`} defaultValue={values?.[index]} type="number" step="1" min={min} max={MAX_COORDINATE} required aria-label={`${name === 'origin' ? '原点' : '尺寸'} ${axis}`} />
    </label>)}
  </div>;
}
