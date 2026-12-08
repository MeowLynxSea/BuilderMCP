import { Icon } from './Icon.tsx';
import { actionsView, replayView, sceneView, viewportView } from '../editor/editor-view.ts';
import { SectionPanel } from './SectionPanel.tsx';

export function EditorViewport() {
  const actions = actionsView.useValue();
  const view = viewportView.useValue();
  const scene = sceneView.useValue();
  const replay = replayView.useValue();
  const recordLabel = replay.recording ? '结束录制' : '录制操作';
  return (
      <section className="editor" aria-label="三维视图">
        <div className="viewbar">
          <div className="view-actions" id="tools" inert={replay.locked} role="group" aria-label="编辑工具">
            <button className="icon-btn" id="undo" onClick={() => actions['undo']?.()} title="撤销 (Ctrl+Z)" aria-label="撤销" aria-keyshortcuts="Control+z" disabled={!scene.canUndo}><Icon name="undo-2" /></button>
            <button className="icon-btn" id="redo" onClick={() => actions['redo']?.()} title="重做 (Ctrl+Y 或 Ctrl+Shift+Z)" aria-label="重做" aria-keyshortcuts="Control+y Control+Shift+z" disabled={!scene.canRedo}><Icon name="redo-2" /></button>
            <span className="toolbar-divider"></span>
            <button className="icon-btn" id="copy-selection" onClick={() => actions['copy-selection']?.()} title="复制选区 (Ctrl+C)" aria-label="复制选区" aria-keyshortcuts="Control+c Meta+c" disabled={!scene.selectionCount}><Icon name="copy" /></button>
            <button className="icon-btn" id="paste-selection" data-tool="paste" onClick={() => actions.tool?.('paste')} title="粘贴选区 (Ctrl+V)" aria-label="粘贴选区" aria-keyshortcuts="Control+v Meta+v" aria-pressed={view.tool === 'paste'} disabled={!view.ready || !scene.hasClipboard}><Icon name="clipboard-paste" /></button>
            <button className="icon-btn" id="select-all" onClick={() => actions['select-all']?.()} title="全选 (Ctrl+A)" aria-label="全选" aria-keyshortcuts="Control+a Meta+a" disabled={!scene.count}><Icon name="box-select" /></button>
            <span className="toolbar-divider"></span>
            <button data-tool="select" className="icon-btn" title="选择 (V) · Shift 多选" aria-label="选择" aria-pressed={view.tool === 'select'} onClick={() => actions.tool?.('select')}><Icon name="mouse-pointer-2" /></button>
            <button data-tool="place" className="icon-btn" title="放置 (P)" aria-label="放置" aria-pressed={view.tool === 'place'} disabled={!view.hasBrush} onClick={() => actions.tool?.('place')}><Icon name="plus" /></button>
            <button data-tool="replace" className="icon-btn" title="替换方块 (R)" aria-label="替换方块" aria-keyshortcuts="R" aria-pressed={view.tool === 'replace'} disabled={!view.hasBrush} onClick={() => actions.tool?.('replace')}><Icon name="replace" /></button>
            <button data-tool="erase" className="icon-btn" title="擦除 (E)" aria-label="擦除" aria-pressed={view.tool === 'erase'} onClick={() => actions.tool?.('erase')}><Icon name="eraser" /></button>
            <span className="toolbar-divider"></span>
            <button data-tool="box" className="icon-btn" title="框选 (B)" aria-label="框选" aria-pressed={view.tool === 'box'} onClick={() => actions.tool?.('box')}><Icon name="square-dashed-mouse-pointer" /></button>
            <button data-tool="fill" className="icon-btn" title="批量放置 (G)" aria-label="批量放置" aria-pressed={view.tool === 'fill'} disabled={!view.hasBrush} onClick={() => actions.tool?.('fill')}><Icon name="paint-bucket" /></button>
            <button data-tool="pick" className="icon-btn" title="吸取方块 (I) · 中键单击" aria-label="吸取方块" aria-pressed={view.tool === 'pick'} onClick={() => actions.tool?.('pick')}><Icon name="pipette" /></button>
          </div>
          <div className="view-actions" role="group" aria-label="视图操作">
            <button className="icon-btn" id="grid-toggle" title="显示网格" aria-label="显示网格" aria-pressed={view.grid} onClick={() => actions['grid-toggle']?.()}><Icon name="grid-3x3" /></button>
            {view.hasSitePlan && <button className="icon-btn" id="site-plan-toggle" title="显示总图覆盖层" aria-label="显示总图覆盖层" aria-pressed={view.sitePlan} onClick={() => actions['site-plan-toggle']?.()}><Icon name="layers" /></button>}
            <button className="icon-btn" id="section-toggle" title="剖切平面 (X)" aria-label="剖切平面" aria-pressed={view.section} aria-keyshortcuts="X" onClick={() => actions['section-toggle']?.()}><Icon name="square-scissors" /></button>
            <button className="icon-btn" id="frame" onClick={() => actions['frame']?.()} inert={replay.locked} title="聚焦建筑 (F)" aria-label="聚焦建筑"><Icon name="scan" /></button>
            <span className="toolbar-divider"></span>
            <button type="button" className="icon-btn view-preset" id="view-angled" data-preset="angled" disabled={!view.ready} onClick={() => actions['preset']?.('angled')} inert={replay.locked} title="旋转到斜视角">斜视</button>
            <button type="button" className="icon-btn view-preset" id="view-isometric" data-preset="isometric" disabled={!view.ready} onClick={() => actions['preset']?.('isometric')} inert={replay.locked} title="旋转到等轴视角">等轴</button>
            <span className="toolbar-divider"></span>
            <button className={`icon-btn${replay.recording ? ' recording' : ''}`} id="record-edits" onClick={() => actions['record-edits']?.()} title={recordLabel} aria-label={recordLabel} disabled={!replay.canRecord}><Icon name={replay.recording ? 'square' : 'circle-dot'} /></button>
            <button className={`icon-btn${replay.locked ? ' playing' : ''}`} id="replay-edits" onClick={() => actions['replay-edits']?.()} title={replay.replayLabel} aria-label={replay.replayLabel} disabled={!replay.canReplay}><Icon name={replay.locked ? 'square' : 'play'} /></button>
          </div>
        </div>
        <div className="viewport" id="viewport">
          <div id="view-error" className="view-error" hidden={!view.error}>{view.error}</div>
          <div className="view-widget">
            <div className="view-compass" role="group" aria-label="坐标轴">
              <canvas id="compass" width="90" height="90" aria-hidden="true"></canvas>
              <button type="button" className="compass-endpoint" data-axis-view="right" disabled={!view.ready} onClick={() => actions['axis-view']?.('right')} aria-label="X 轴侧视" title="从 +X 方向侧视"></button>
              <button type="button" className="compass-endpoint" data-axis-view="top" disabled={!view.ready} onClick={() => actions['axis-view']?.('top')} aria-label="Y 轴俯视" title="从 +Y 方向俯视"></button>
              <button type="button" className="compass-endpoint" data-axis-view="front" disabled={!view.ready} onClick={() => actions['axis-view']?.('front')} aria-label="Z 轴正视" title="从 +Z 方向正视"></button>
            </div>
            <div className="t-seg t-seg-sm view-presets" role="group" aria-label="相机投影">
              <button id="projection-perspective" className="t-seg-item" data-projection="perspective" disabled={!view.ready} onClick={() => actions['projection']?.('perspective')} aria-pressed={view.projection === 'perspective'} title="透视投影">透视</button>
              <button id="projection-orthographic" className="t-seg-item" data-projection="orthographic" disabled={!view.ready} onClick={() => actions['projection']?.('orthographic')} aria-pressed={view.projection === 'orthographic'} title="正交投影">正交</button>
            </div>
          </div>
          <button className="icon-btn help-button" id="help" onClick={() => actions['help']?.()} aria-label="操作快捷键" title="操作快捷键 (F1)"><Icon name="circle-help" /></button>
          <SectionPanel />
        </div>
      </section>
  );
}
