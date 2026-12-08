import type { FormEvent, MouseEvent } from 'react';
import { actionsView, fileProgressView, packsView, projectDialogView, unsavedView } from '../editor/editor-view.ts';
import { desktop } from '../editor/desktop.ts';
import { MINECRAFT_RELEASES } from '../core/minecraft-versions.ts';
import { randomWorldSeed } from '../core/world-seed.ts';
import { BrushProperties } from './BlockPalette.tsx';
import { PackList, PackProgress } from './ResourcePacks.tsx';
import { ToastStack } from './ToastStack.tsx';
import { Icon } from './Icon.tsx';
import { PreferencesDialog } from './PreferencesDialog.tsx';
import { ProjectVersionsDialog } from './ProjectVersionsDialog.tsx';

export function EditorDialogs() {
  const actions = actionsView.useValue();
  const { busy, error } = packsView.useValue();
  const project = projectDialogView.useValue();
  const unsaved = unsavedView.useValue();
  const progress = fileProgressView.useValue();
  function updateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    actions['project-update']?.(
      (form.elements.namedItem('name') as HTMLInputElement).value,
      (form.elements.namedItem('version') as HTMLInputElement).value,
      (form.elements.namedItem('seed') as HTMLInputElement).value,
    );
  }
  function randomizeSeed(event: MouseEvent<HTMLButtonElement>) {
    const input = event.currentTarget.form?.elements.namedItem('seed') as HTMLInputElement | null;
    if (input) input.value = randomWorldSeed();
  }
  return (
    <>
    <dialog id="pack-dialog" className="dlg-card" aria-labelledby="pack-dialog-title">
      <div className="dlg-header"><div><h2 id="pack-dialog-title">全局资源包</h2><p>拖动把手排序。资源包从下往上加载，上层优先。</p></div><button className="icon-btn" data-close aria-label="关闭"><Icon name="x" /></button></div>
      <div className="dlg-body">
        <PackProgress />
        <PackList />
        <p className="error-banner dialog-error" id="pack-error" role="alert" hidden={!error}>{error}</p>
      </div>
      <div className="dlg-footer">
        <button className="btn" disabled={busy || !desktop} onClick={() => actions['pack-import']?.('folder')} title="选择包含 assets 的资源包根目录"><Icon name="folder-open" />导入解包资源包</button>
        <button className="btn" disabled={busy || !desktop} onClick={() => actions['pack-import']?.('archive-folder')} title="批量导入所选目录中的 ZIP 和 JAR"><Icon name="folder-archive" />批量导入目录</button>
        <button className="btn btn-primary" disabled={busy || !desktop} onClick={() => actions['pack-import']?.('archive')}><Icon name="package-plus" />导入 ZIP / JAR</button>
      </div>
    </dialog>

    <PreferencesDialog />
    <ProjectVersionsDialog />
    <dialog id="project-dialog" className="dlg-card dlg-card-sm">
      <form id="project-form" onSubmit={updateProject}>
        <div className="dlg-header"><h2>项目设置</h2><button className="icon-btn" type="button" data-close aria-label="关闭"><Icon name="x" /></button></div>
        <div className="dlg-body" key={project?.revision}>
          <div className="field"><label htmlFor="edit-name">项目名称</label><input className="input" id="edit-name" name="name" defaultValue={project?.name ?? ''} maxLength={120} required /></div>
          <div className="field"><label htmlFor="edit-minecraft-version">Java 版导出版本</label><select className="select" id="edit-minecraft-version" name="version" defaultValue={String(project?.version ?? project?.dataVersion ?? '')} required>
            {project && !project.version && <option value={project.dataVersion}>保留原版本</option>}
            {MINECRAFT_RELEASES.map(([version]) => <option key={version}>{version}</option>)}
          </select></div>
          <div className="field">
            <label htmlFor="edit-seed">世界种子</label>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input className="input" id="edit-seed" name="seed" defaultValue={project?.seed ?? ''} maxLength={120} placeholder="64 位整数或任意文本" required style={{ flex: 1 }} />
              <button className="btn" type="button" onClick={randomizeSeed} title="生成随机 64 位世界种子">随机</button>
            </div>
          </div>
        </div>
        <div className="dlg-footer"><button className="btn" type="button" data-close>取消</button><button className="btn btn-primary" type="submit">应用</button></div>
      </form>
    </dialog>

    <dialog id="unsaved-dialog" className="dlg-card dlg-card-sm" role="alertdialog" aria-labelledby="unsaved-title" aria-describedby="unsaved-message">
      <form id="unsaved-form" method="dialog">
        <div className="dlg-header"><h2 id="unsaved-title">有未保存的修改</h2></div>
        <div className="dlg-body">
          <p className="dlg-message" id="unsaved-message">{unsaved?.message}</p>
        </div>
        <div className="dlg-footer">
          <button className="btn" type="submit" value="cancel" autoFocus>取消</button>
          <button className="btn btn-danger" type="submit" value="discard">不保存</button>
          <button className="btn btn-primary" type="submit" value="save">保存</button>
        </div>
      </form>
    </dialog>

    <div className="brush-popover ctx-menu" id="brush-popover" popover="manual" role="dialog" aria-labelledby="brush-popover-title">
      <div className="section-heading">
        <h2 id="brush-popover-title">画笔属性</h2>
        <button type="button" className="icon-btn icon-btn-sm" id="close-brush-popover" aria-label="关闭画笔属性" title="关闭画笔属性"><Icon name="x" /></button>
      </div>
      <BrushProperties />
    </div>
    <div id="file-drop-hint" className="file-drop-hint" popover="manual" aria-hidden="true">
      <div><strong>松开鼠标以处理文件</strong><span id="file-drop-formats"></span></div>
    </div>
    <div id="file-progress" className="file-progress" popover="manual" role="status" aria-atomic="true">
      <span className="t-spinner" aria-hidden="true"></span>
      <div className="file-progress-detail">
        <strong id="file-progress-title">{progress?.title}</strong>
        <span id="file-progress-name">{progress?.name}</span>
        <span id="file-progress-stage">{progress?.stage}</span>
      </div>
    </div>
    <ToastStack />
    </>
  );
}
