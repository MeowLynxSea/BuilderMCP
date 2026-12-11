import { windowView } from '../editor/editor-view.ts';
import { desktop } from '../editor/desktop.ts';
import { actionsView, replayView, sceneView, viewportView } from '../editor/editor-view.ts';
import { Icon } from './Icon.tsx';
import { ProjectTabs } from './ProjectTabs.tsx';

export function EditorHeader() {
  const { customControls, maximized } = windowView.useValue();
  const maximizeLabel = maximized ? '还原' : '最大化';
  const actions = actionsView.useValue();
  const scene = sceneView.useValue();
  const view = viewportView.useValue();
  const replay = replayView.useValue();
  return (
    <header className="drag-region editor-header" id="topbar" data-tauri-drag-region="">
      <nav className="main-menus" aria-label="主菜单" data-tauri-drag-region="">
        <div className="dropdown">
          <button className="menu-trigger titlebar-btn titlebar-menu" id="file-menu-button" aria-haspopup="menu" aria-controls="file-menu" aria-expanded="false">文件</button>
          <div className="menu ctx-menu" id="file-menu" role="menu" aria-labelledby="file-menu-button" hidden>
            <button id="project-new" onClick={() => actions['project-new']?.()} className="ctx-item" aria-keyshortcuts="Control+N Meta+N"><span className="ctx-icon"><Icon name="file-plus" /></span><span className="ctx-label">新建项目</span><kbd className="ctx-shortcut">Ctrl+N</kbd></button>
            <button id="project-open" onClick={() => actions['project-open']?.()} className="ctx-item" aria-keyshortcuts="Control+O Meta+O"><span className="ctx-icon"><Icon name="folder-open" /></span><span className="ctx-label">打开文件…</span><kbd className="ctx-shortcut">Ctrl+O</kbd></button>
            <button id="project-save" onClick={() => actions['project-save']?.()} className="ctx-item" aria-keyshortcuts="Control+S Meta+S"><span className="ctx-icon"><Icon name="save" /></span><span className="ctx-label">保存</span><kbd className="ctx-shortcut">Ctrl+S</kbd></button>
            <button id="project-save-as" onClick={() => actions['project-save-as']?.()} className="ctx-item"><span className="ctx-icon"><Icon name="copy" /></span><span className="ctx-label">另存为…</span></button>
            <div className="ctx-sep" role="separator"></div>
            <button id="project-versions" onClick={() => actions['project-versions']?.()} className="ctx-item" aria-haspopup="dialog" aria-controls="versions-dialog"><span className="ctx-icon"><Icon name="layers" /></span><span className="ctx-label">工程版本管理…</span></button>
            <button id="project-settings" onClick={() => actions['project-settings']?.()} className="ctx-item"><span className="ctx-icon"><Icon name="sliders-horizontal" /></span><span className="ctx-label">项目设置…</span></button>
            <button id="project-close" onClick={() => actions['project-close']?.()} className="ctx-item" aria-keyshortcuts="Control+W Meta+W"><span className="ctx-icon"><Icon name="x" /></span><span className="ctx-label">关闭当前标签页</span><kbd className="ctx-shortcut">Ctrl+W</kbd></button>
          </div>
        </div>
        <div className="dropdown">
          <button className="menu-trigger titlebar-btn titlebar-menu" id="edit-menu-button" aria-haspopup="menu" aria-controls="edit-menu" aria-expanded="false">编辑</button>
          <div className="menu ctx-menu" id="edit-menu" role="menu" aria-labelledby="edit-menu-button" hidden>
            <button onClick={() => actions['undo']?.()} disabled={replay.locked || !scene.canUndo} className="ctx-item" aria-keyshortcuts="Control+Z Meta+Z"><span className="ctx-icon"><Icon name="undo-2" /></span><span className="ctx-label">撤销</span><kbd className="ctx-shortcut">Ctrl+Z</kbd></button>
            <button onClick={() => actions['redo']?.()} disabled={replay.locked || !scene.canRedo} className="ctx-item" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z"><span className="ctx-icon"><Icon name="redo-2" /></span><span className="ctx-label">重做</span><kbd className="ctx-shortcut">Ctrl+Y</kbd></button>
            <div className="ctx-sep" role="separator"></div>
            <button onClick={() => actions['copy-selection']?.()} disabled={replay.locked || !scene.selectionCount} className="ctx-item" aria-keyshortcuts="Control+C Meta+C"><span className="ctx-icon"><Icon name="copy" /></span><span className="ctx-label">复制选区</span><kbd className="ctx-shortcut">Ctrl+C</kbd></button>
            <button onClick={() => actions['paste-selection']?.()} disabled={replay.locked || !view.ready || !scene.hasClipboard} className="ctx-item" aria-keyshortcuts="Control+V Meta+V"><span className="ctx-icon"><Icon name="clipboard-paste" /></span><span className="ctx-label">粘贴选区</span><kbd className="ctx-shortcut">Ctrl+V</kbd></button>
            <div className="ctx-sep" role="separator"></div>
            <button onClick={() => actions['select-all']?.()} disabled={replay.locked || !scene.count} className="ctx-item" aria-keyshortcuts="Control+A Meta+A"><span className="ctx-icon"><Icon name="box-select" /></span><span className="ctx-label">全选</span><kbd className="ctx-shortcut">Ctrl+A</kbd></button>
            <button onClick={() => actions['delete-selection']?.()} disabled={replay.locked || !scene.selectionCount} className="ctx-item danger" aria-keyshortcuts="Delete"><span className="ctx-icon"><Icon name="trash-2" /></span><span className="ctx-label">删除选区</span><kbd className="ctx-shortcut">Del</kbd></button>
          </div>
        </div>
        <div className="dropdown">
          <button className="menu-trigger titlebar-btn titlebar-menu" id="view-menu-button" aria-haspopup="menu" aria-controls="view-menu" aria-expanded="false">视图</button>
          <div className="menu ctx-menu" id="view-menu" role="menu" aria-labelledby="view-menu-button" hidden>
            <button id="search-blocks" onClick={() => actions['search-blocks']?.()} className="ctx-item" aria-keyshortcuts="/"><span className="ctx-icon"><Icon name="search" /></span><span className="ctx-label">搜索方块</span><kbd className="ctx-shortcut">/</kbd></button>
            <button onClick={() => actions['grid-toggle']?.()} className="ctx-item" role="menuitemcheckbox" aria-checked={view.grid}><span className="ctx-icon"><Icon name="grid-3x3" /></span><span className="ctx-label">显示网格</span><span className="ctx-check"><Icon name="check" /></span></button>
            <button onClick={() => actions['frame']?.()} disabled={replay.locked || false} className="ctx-item" aria-keyshortcuts="F"><span className="ctx-icon"><Icon name="scan" /></span><span className="ctx-label">聚焦建筑</span><kbd className="ctx-shortcut">F</kbd></button>
            <div className="ctx-sep" role="separator"></div>
            <button onClick={() => actions.preset?.('angled')} disabled={replay.locked || !view.ready} className="ctx-item"><span className="ctx-icon"><Icon name="box" /></span><span className="ctx-label">斜视角</span></button>
            <button onClick={() => actions.preset?.('isometric')} disabled={replay.locked || !view.ready} className="ctx-item"><span className="ctx-icon"><Icon name="box" /></span><span className="ctx-label">等轴视角</span></button>
            <button onClick={() => actions.projection?.('perspective')} disabled={!view.ready} className="ctx-item" role="menuitemradio" aria-checked={view.projection === 'perspective'}><span className="ctx-icon"><Icon name="box" /></span><span className="ctx-label">透视投影</span><span className="ctx-check"><Icon name="check" /></span></button>
            <button onClick={() => actions.projection?.('orthographic')} disabled={!view.ready} className="ctx-item" role="menuitemradio" aria-checked={view.projection === 'orthographic'}><span className="ctx-icon"><Icon name="square" /></span><span className="ctx-label">正交投影</span><span className="ctx-check"><Icon name="check" /></span></button>
          </div>
        </div>
        <div className="dropdown">
          <button className="menu-trigger titlebar-btn titlebar-menu" id="tools-menu-button" aria-haspopup="menu" aria-controls="tools-menu" aria-expanded="false">工具</button>
          <div className="menu ctx-menu" id="tools-menu" role="menu" aria-labelledby="tools-menu-button" hidden>
            <button onClick={() => actions['pack-manager']?.()} className="ctx-item" aria-keyshortcuts="Control+Shift+P Meta+Shift+P"><span className="ctx-icon"><Icon name="package" /></span><span className="ctx-label">资源包管理…</span><kbd className="ctx-shortcut">Ctrl+Shift+P</kbd></button>
            <button onClick={() => actions['app-settings']?.('mcp')} className="ctx-item" aria-keyshortcuts="Control+Shift+M Meta+Shift+M"><span className="ctx-icon"><Icon name="plug" /></span><span className="ctx-label">MCP 设置</span><kbd className="ctx-shortcut">Ctrl+Shift+M</kbd></button>
            <div className="ctx-sep" role="separator"></div>
            <button onClick={() => actions['record-edits']?.()} disabled={!replay.canRecord} className="ctx-item"><span className="ctx-icon"><Icon name="circle-dot" /></span><span className="ctx-label">{replay.recording ? '结束录制' : '录制操作'}</span></button>
            <button onClick={() => actions['replay-edits']?.()} disabled={!replay.canReplay} className="ctx-item"><span className="ctx-icon"><Icon name="play" /></span><span className="ctx-label">{replay.replayLabel}</span></button>
            <div className="ctx-sep" role="separator"></div>
            <button onClick={() => actions['help']?.()} className="ctx-item" aria-keyshortcuts="F1"><span className="ctx-icon"><Icon name="keyboard" /></span><span className="ctx-label">操作快捷键…</span><kbd className="ctx-shortcut">F1</kbd></button>
            <button onClick={() => actions['app-settings']?.()} className="ctx-item" aria-keyshortcuts="Control+, Meta+,"><span className="ctx-icon"><Icon name="settings-2" /></span><span className="ctx-label">偏好设置…</span><kbd className="ctx-shortcut">Ctrl+,</kbd></button>
          </div>
        </div>
      </nav>
      <ProjectTabs />
      <div className="titlebar-tools" data-tauri-drag-region="">
        <div className="dropdown export-dropdown">
          <button className="btn btn-primary btn-sm" id="export-menu-button" aria-haspopup="menu" aria-controls="export-menu" aria-expanded="false" aria-label="导出" aria-keyshortcuts="Control+Shift+E Control+Shift+S Meta+Shift+E Meta+Shift+S"><Icon name="download" /><span>导出</span><Icon name="chevron-down" className="chevron" /></button>
          <div className="menu ctx-menu" id="export-menu" role="menu" aria-labelledby="export-menu-button" hidden>
            <button onClick={() => actions.export?.('nbt')} className="ctx-item"><span className="ctx-icon"><Icon name="file-box" /></span><span className="ctx-label">Java 版结构</span><span className="ctx-detail">.nbt</span></button>
            <button onClick={() => actions.export?.('schem')} className="ctx-item"><span className="ctx-icon"><Icon name="file-box" /></span><span className="ctx-label">WorldEdit 原理图</span><span className="ctx-detail">.schem</span></button>
            <button onClick={() => actions.export?.('litematic')} className="ctx-item"><span className="ctx-icon"><Icon name="layers" /></span><span className="ctx-label">投影文件</span><span className="ctx-detail">.litematic</span></button>
            <button onClick={() => actions.export?.('mcstructure')} className="ctx-item" hidden={!desktop} disabled={!desktop}><span className="ctx-icon"><Icon name="box" /></span><span className="ctx-label">基岩版结构</span><span className="ctx-detail">.mcstructure</span></button>
            <div className="ctx-sep" role="separator"></div>
            <button id="export-image" className="ctx-item" disabled={!view.ready || !scene.count} onClick={() => actions['export-image']?.()}><span className="ctx-icon"><Icon name="image-down" /></span><span className="ctx-label">透明图片</span><span className="ctx-detail">.png</span></button>
          </div>
        </div>
        <button type="button" className="titlebar-btn" id="app-settings" onClick={() => actions['app-settings']?.()} data-tip="偏好设置 (Ctrl+,)" aria-label="偏好设置" aria-haspopup="dialog" aria-controls="app-settings-dialog"><Icon name="settings-2" /></button>
      </div>
      {/* Windows / Linux 无边框窗口的窗口控制按钮组：与 termii 同款，
           自成一组贴标题栏最右端（最小化 / 最大化 / 关闭）。macOS 用系统
           红绿灯，整组保持 hidden（见 .window-controls[hidden]）。 */}
      <div className="window-controls" id="window-controls" role="group" aria-label="窗口控制" hidden={!customControls}>
        <button type="button" className="wc-btn titlebar-btn" id="window-minimize" onClick={() => actions['window-minimize']?.()} data-tip="最小化" aria-label="最小化"><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg></button>
        <button type="button" className="wc-btn titlebar-btn" id="window-maximize" onClick={() => actions['window-maximize']?.()} data-tip={maximizeLabel} aria-label={maximizeLabel}><svg className="maximize-icon" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none" /></svg><svg className="restore-icon" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 0.5h6v6H8V2H3.5zM0.5 3.5h6v6h-6z" stroke="currentColor" strokeWidth="1" fill="none" /></svg></button>
        <button type="button" className="wc-btn wc-close titlebar-btn" id="window-close" onClick={() => actions['window-close']?.()} data-tip="关闭" aria-label="关闭"><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" /></svg></button>
      </div>
    </header>
  );
}
