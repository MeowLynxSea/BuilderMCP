import { Icon } from './Icon.tsx';
import { actionsView, replayView, sceneView, viewportView } from '../editor/editor-view.ts';
import { SectionPanel } from './SectionPanel.tsx';
import { useContextMenu, type ContextMenuEntry } from './ContextMenu.tsx';

export function EditorViewport() {
  const actions = actionsView.useValue();
  const view = viewportView.useValue();
  const scene = sceneView.useValue();
  const replay = replayView.useValue();
  const menu = useContextMenu();
  const recordLabel = replay.recording ? '结束录制' : '录制操作';
  const locked = replay.locked;

  // 画布右键菜单：编辑操作、工具切换、视图开关。右键在画布上同时是
  // 「相机平移」的拖拽手势，所以等鼠标松开、没有位移才弹菜单。
  const menuItems = (): ContextMenuEntry[] => [
    { key: 'undo', label: '撤销', icon: <Icon name="undo-2" />, shortcut: 'Ctrl+Z', disabled: locked || !scene.canUndo, onSelect: () => actions['undo']?.() },
    { key: 'redo', label: '重做', icon: <Icon name="redo-2" />, shortcut: 'Ctrl+Y', disabled: locked || !scene.canRedo, onSelect: () => actions['redo']?.() },
    { key: 'edit-sep', separator: true },
    { key: 'copy', label: '复制选区', icon: <Icon name="copy" />, shortcut: 'Ctrl+C', disabled: locked || !scene.selectionCount, onSelect: () => actions['copy-selection']?.() },
    { key: 'paste', label: '粘贴选区', icon: <Icon name="clipboard-paste" />, shortcut: 'Ctrl+V', disabled: locked || !view.ready || !scene.hasClipboard, onSelect: () => actions['paste-selection']?.() },
    { key: 'delete', label: '删除选区', icon: <Icon name="trash-2" />, shortcut: 'Del', danger: true, disabled: locked || !scene.selectionCount, onSelect: () => actions['delete-selection']?.() },
    { key: 'select-all', label: '全选', icon: <Icon name="box-select" />, shortcut: 'Ctrl+A', disabled: locked || !scene.count, onSelect: () => actions['select-all']?.() },
    { key: 'tool-sep', separator: true },
    { key: 'tool-header', header: true, label: '工具' },
    { key: 'tool-select', label: '选择', icon: <Icon name="mouse-pointer-2" />, shortcut: 'V', checked: view.tool === 'select', onSelect: () => actions.tool?.('select') },
    { key: 'tool-place', label: '放置', icon: <Icon name="plus" />, shortcut: 'P', checked: view.tool === 'place', disabled: !view.hasBrush, onSelect: () => actions.tool?.('place') },
    { key: 'tool-replace', label: '替换方块', icon: <Icon name="replace" />, shortcut: 'R', checked: view.tool === 'replace', disabled: !view.hasBrush, onSelect: () => actions.tool?.('replace') },
    { key: 'tool-erase', label: '擦除', icon: <Icon name="eraser" />, shortcut: 'E', checked: view.tool === 'erase', onSelect: () => actions.tool?.('erase') },
    { key: 'tool-box', label: '框选', icon: <Icon name="square-dashed-mouse-pointer" />, shortcut: 'B', checked: view.tool === 'box', onSelect: () => actions.tool?.('box') },
    { key: 'tool-fill', label: '批量放置', icon: <Icon name="paint-bucket" />, shortcut: 'G', checked: view.tool === 'fill', disabled: !view.hasBrush, onSelect: () => actions.tool?.('fill') },
    { key: 'tool-pick', label: '吸取方块', icon: <Icon name="pipette" />, shortcut: 'I', checked: view.tool === 'pick', onSelect: () => actions.tool?.('pick') },
    { key: 'view-sep', separator: true },
    { key: 'view-header', header: true, label: '视图' },
    { key: 'grid', label: '显示网格', icon: <Icon name="grid-3x3" />, checked: view.grid, onSelect: () => actions['grid-toggle']?.() },
    ...(view.hasSitePlan ? [{ key: 'site-plan', label: '显示总图覆盖层', icon: <Icon name="layers" />, checked: view.sitePlan, onSelect: () => actions['site-plan-toggle']?.() }] : []),
    { key: 'section', label: '剖切平面', icon: <Icon name="square-scissors" />, shortcut: 'X', checked: view.section, onSelect: () => actions['section-toggle']?.() },
    { key: 'frame', label: '聚焦建筑', icon: <Icon name="scan" />, shortcut: 'F', disabled: locked, onSelect: () => actions['frame']?.() },
    { key: 'angled', label: '斜视角', icon: <Icon name="box" />, disabled: locked || !view.ready, onSelect: () => actions.preset?.('angled') },
    { key: 'isometric', label: '等轴视角', icon: <Icon name="box" />, disabled: locked || !view.ready, onSelect: () => actions.preset?.('isometric') },
    { key: 'perspective', label: '透视投影', icon: <Icon name="square" />, checked: view.projection === 'perspective', disabled: !view.ready, onSelect: () => actions.projection?.('perspective') },
    { key: 'orthographic', label: '正交投影', icon: <Icon name="square" />, checked: view.projection === 'orthographic', disabled: !view.ready, onSelect: () => actions.projection?.('orthographic') },
    { key: 'export-sep', separator: true },
    { key: 'export-image', label: '导出透明图片', icon: <Icon name="image-down" />, detail: '.png', disabled: !view.ready || !scene.count, onSelect: () => actions['export-image']?.() },
  ];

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
        <div className="viewport" id="viewport" onContextMenu={event => menu.openOnRelease(event, menuItems())}>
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
        {menu.menu}
      </section>
  );
}
