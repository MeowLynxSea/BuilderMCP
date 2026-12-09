import { useLayoutEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import { Icon } from './Icon.tsx';
import { actionsView, tabsView, type ProjectTab } from '../editor/editor-view.ts';
import { useContextMenu } from './ContextMenu.tsx';

export function ProjectTabs() {
  const tabs = tabsView.useValue();
  const actions = actionsView.useValue();
  const menu = useContextMenu();
  const active = tabs.find(tab => tab.active)?.id;
  const activeTab = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, tabs.length]);

  // 项目标签右键：切换、保存、关闭。
  function openMenu(event: MouseEvent<HTMLDivElement>, tab: ProjectTab) {
    menu.open(event, [
      ...(tab.active ? [] : [{
        key: 'select', label: `切换到 ${tab.title}`, icon: <Icon name="file-box" />, onSelect: () => tab.select(),
      }]),
      { key: 'save', label: '保存项目', icon: <Icon name="save" />, shortcut: 'Ctrl+S', disabled: !tab.active, onSelect: () => actions['project-save']?.() },
      { key: 'save-as', label: '另存为…', icon: <Icon name="copy" />, disabled: !tab.active, onSelect: () => actions['project-save-as']?.() },
      { key: 'sep', separator: true },
      { key: 'close', label: '关闭项目', icon: <Icon name="x" />, shortcut: 'Ctrl+W', danger: true, onSelect: () => tab.close() },
    ]);
  }

  return (
    <nav className="t-tabs" id="project-tabs" aria-label="打开的项目" data-tauri-drag-region="">
      {tabs.map(tab => {
        const { id, title, tooltip, dirty, active, select, close } = tab;
        return (
        <div key={id} ref={active ? activeTab : null} className={`t-tab project-tab${active ? ' active' : ''}`}
          onContextMenu={event => openMenu(event, tab)}>
          <button className="project-tab-select" title={tooltip} aria-current={active ? 'page' : undefined} onClick={select}>
            <Icon name="file-box" />
            <span className="project-tab-name" id={active ? 'project-name' : undefined}>{title}</span>
            <span className="dirty-dot" id={active ? 'project-dirty' : undefined} title="有未保存的修改" hidden={!dirty} />
          </button>
          <button className="icon-btn icon-btn-sm project-tab-close" title="关闭项目" aria-label={`关闭 ${title}`} onClick={close}><Icon name="x" /></button>
        </div>
        );
      })}
      {menu.menu}
    </nav>
  );
}
