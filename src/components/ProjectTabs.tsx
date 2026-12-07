import { useLayoutEffect, useRef } from 'react';
import { Icon } from './Icon.tsx';
import { tabsView } from '../editor/editor-view.ts';

export function ProjectTabs() {
  const tabs = tabsView.useValue();
  const active = tabs.find(tab => tab.active)?.id;
  const activeTab = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, tabs.length]);
  return (
    <nav className="t-tabs" id="project-tabs" aria-label="打开的项目" data-tauri-drag-region="">
      {tabs.map(({ id, title, tooltip, dirty, active, select, close }) => (
        <div key={id} ref={active ? activeTab : null} className={`t-tab project-tab${active ? ' active' : ''}`}>
          <button className="project-tab-select" title={tooltip} aria-current={active ? 'page' : undefined} onClick={select}>
            <Icon name="file-box" />
            <span className="project-tab-name" id={active ? 'project-name' : undefined}>{title}</span>
            <span className="dirty-dot" id={active ? 'project-dirty' : undefined} title="有未保存的修改" hidden={!dirty} />
          </button>
          <button className="icon-btn icon-btn-sm project-tab-close" title="关闭项目" aria-label={`关闭 ${title}`} onClick={close}><Icon name="x" /></button>
        </div>
      ))}
    </nav>
  );
}
