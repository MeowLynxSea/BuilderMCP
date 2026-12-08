import { actionsView } from '../editor/editor-view.ts';
import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import Sortable from 'sortablejs';
import { desktop } from '../editor/desktop.ts';
import { localeName } from '../packs/locales.ts';
import { Icon } from './Icon.tsx';
import { packsView, packProgressView, type PackInfo, type PackProgressView } from '../editor/editor-view.ts';
import { useContextMenu } from './ContextMenu.tsx';
import { copyText } from '../ui/clipboard.ts';
import { toast } from '../ui/ui.ts';

export function PackFooter() {
  const actions = actionsView.useValue();
  const { packs } = packsView.useValue();
  const active = packs.filter(pack => pack.data).length;
  const failed = packs.filter(pack => pack.error).length;
  const summary = failed ? `${active} 个已加载 · ${failed} 个失败` : active ? `${active} 个全局资源包` : '尚未加载资源包';
  return <div className="pack-footer">
    <div className="pack-emblem"><Icon name="package" /></div>
    <div className="pack-caption"><strong>资源包</strong><span id="pack-summary">{summary}</span></div>
    <button className="btn btn-sm" id="pack-manager" onClick={() => actions['pack-manager']?.()}><Icon name="plus" />{packs.length ? '管理' : '导入'}</button>
  </div>;
}

export function PackList() {
  const { packs, busy, onOrder, onReload, onRemove } = packsView.useValue();
  const list = useRef<HTMLDivElement | null>(null);
  const sortable = useRef<Sortable | null>(null);
  const menu = useContextMenu();
  const canSort = desktop && !busy && packs.length > 1;
  useLayoutEffect(() => {
    if (!desktop) return;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const instance = Sortable.create(list.current!, {
      draggable: '.pack-row', handle: '.pack-handle', dataIdAttr: 'data-pack-id', direction: 'vertical',
      forceFallback: true, fallbackTolerance: 4, ghostClass: 'pack-placeholder', fallbackClass: 'pack-dragging',
      animation: motion.matches ? 0 : 160, easing: 'ease-out', disabled: true,
      onEnd({ item, oldDraggableIndex, newDraggableIndex }) {
        const current = packsView.get();
        if (oldDraggableIndex === newDraggableIndex) return;
        const order = instance.toArray();
        instance.sort(current.packs.map(pack => pack.id));
        if (!current.busy) void current.onOrder(order, item.dataset.packId);
      },
    });
    sortable.current = instance;
    const updateMotion = (event: MediaQueryListEvent) => instance.option('animation', event.matches ? 0 : 160);
    motion.addEventListener('change', updateMotion);
    return () => { motion.removeEventListener('change', updateMotion); instance.destroy(); };
  }, []);
  useLayoutEffect(() => { sortable.current?.option('disabled', !canSort); }, [canSort]);

  function move(event: KeyboardEvent<HTMLButtonElement>, id: string) {
    const steps: Record<string, number> = { ArrowUp: -1, ArrowDown: 1 };
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    shift(id, step);
  }

  /** 把资源包挪动一格：键盘方向键与右键菜单共用。 */
  function shift(id: string, step: number) {
    if (!canSort || Sortable.active) return;
    const order = packs.map(pack => pack.id);
    const from = order.indexOf(id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= order.length) return;
    order.splice(from, 1);
    order.splice(to, 0, id);
    void onOrder(order, id);
  }

  // 资源包行右键：调顺序、重新加载、复制路径、移除。
  function openMenu(event: MouseEvent<HTMLDivElement>, pack: PackInfo) {
    const index = packs.findIndex(item => item.id === pack.id);
    menu.open(event, [
      { key: 'up', label: '上移', icon: <Icon name="arrow-up" />, disabled: busy || index <= 0, onSelect: () => shift(pack.id, -1) },
      { key: 'down', label: '下移', icon: <Icon name="arrow-down" />, disabled: busy || index < 0 || index >= packs.length - 1, onSelect: () => shift(pack.id, 1) },
      { key: 'move-sep', separator: true },
      { key: 'reload', label: '重新加载', icon: <Icon name="refresh-cw" />, disabled: busy, onSelect: () => onReload(pack.id) },
      ...(pack.path ? [{
        key: 'copy-path', label: '复制路径', icon: <Icon name="copy" />,
        onSelect: () => { void copyText(pack.path!).then(copied => toast(copied ? '已复制资源包路径' : '复制失败', !copied)); },
      }] : []),
      { key: 'remove-sep', separator: true },
      { key: 'remove', label: '移除资源包', icon: <Icon name="trash-2" />, danger: true, disabled: busy, onSelect: () => onRemove(pack) },
    ]);
  }

  return <div id="pack-list" className="pack-list" ref={list}>
    {!packs.length && <p className="palette-message">{busy ? '正在读取资源包…' : desktop ? '尚未导入资源包' : '请在桌面应用中导入资源包'}</p>}
    {packs.map(pack => {
      const kind = pack.kind === 'folder' ? '文件夹' : pack.kind.toUpperCase();
      const summary = [kind];
      if (pack.data?.states.size) summary.push(`${pack.data.states.size.toLocaleString()} 个方块定义`);
      if (pack.data?.languages.size) summary.push(`${pack.data.languages.size.toLocaleString()} 种语言`);
      return <div className="pack-row" key={pack.id} data-pack-id={pack.id} onContextMenu={event => openMenu(event, pack)}>
        <button className="icon-btn icon-btn-sm pack-handle" disabled={!canSort} title="拖动排序，也可使用方向键"
          aria-label={`调整 ${pack.name} 的顺序`} aria-keyshortcuts="ArrowUp ArrowDown" onKeyDown={event => move(event, pack.id)}><Icon name="grip-vertical" /></button>
        <div>
          <strong title={pack.name}>{pack.name}</strong>
          <span className={pack.error ? 'pack-load-error' : undefined} title={pack.data?.languages.size ? [...pack.data.languages.keys()].map(localeName).join('、') : undefined}>
            {pack.error ? `加载失败 · ${pack.error}${pack.data ? '（仍使用上次加载的资源）' : ''}` : pack.data ? summary.join(' · ') : '正在加载…'}
          </span>
          {pack.path && <span className="pack-source" title={pack.path}>{pack.path}</span>}
        </div>
        <button type="button" className="icon-btn icon-btn-sm pack-reload" disabled={busy} title="重新加载资源包" aria-label={`重新加载 ${pack.name}`} onClick={() => onReload(pack.id)}><Icon name="refresh-cw" /></button>
        <button type="button" className="icon-btn icon-btn-sm danger pack-remove" disabled={busy} title="从资源包列表移除" aria-label={`移除 ${pack.name}`} onClick={() => onRemove(pack)}><Icon name="trash-2" /></button>
      </div>;
    })}
    {menu.menu}
  </div>;
}

function ProgressBar({ value, max }: { value: number; max: number }) {
  return <div className={`t-progress${max ? '' : ' indeterminate'}`}>
    <span className="t-progress-fill" style={max ? { width: `${Math.round(Math.min(max, value) / max * 100)}%` } : undefined} />
  </div>;
}

export function PackProgress() {
  const progress = packProgressView.useValue();
  const { total, completed = 0, name = '当前资源包', stage, processed, files }: PackProgressView = progress ?? {};
  return <div className="pack-progress" hidden={!progress}>
    <div className="pack-progress-label"><span>资源包总进度</span><span className="t-num">{total ? `${completed} / ${total}` : ''}</span></div>
    <ProgressBar value={completed + (files ? (processed as number) / files : 0)} max={total as number} />
    <div className="pack-progress-label"><span title={name}>{name}</span><span>{files ? `${stage} ${processed} / ${files}` : stage}</span></div>
    <ProgressBar value={processed as number} max={files as number} />
  </div>;
}
