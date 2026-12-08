import { useEffect, useRef, useState } from 'react';
import { ContextMenu, type ContextMenuEntry } from './ContextMenu.tsx';
import { Icon } from './Icon.tsx';

interface EditTarget {
  id: number;
  x: number;
  y: number;
  field: HTMLElement;
  selected: string;
}

/** 文本框里选中的文字。 */
function selectionOf(field: HTMLElement): string {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
  }
  return window.getSelection()?.toString() ?? '';
}

/** 把文字插进光标处，并通知框架（受控输入框靠这个事件同步状态）。 */
function insertText(field: HTMLElement, text: string) {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    field.setRangeText(text, start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  document.execCommand('insertText', false, text);
}

/** 删掉选中的文字并写进剪贴板。 */
async function cutSelection(field: HTMLElement, text: string) {
  field.focus({ preventScroll: true });
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    document.execCommand('cut');
    return;
  }
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const start = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? 0;
    field.setRangeText('', start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  document.execCommand('delete');
}

/** 把选中的文字写进剪贴板。 */
async function copySelection(field: HTMLElement, text: string) {
  field.focus({ preventScroll: true });
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    document.execCommand('copy');
  }
}

/** 把剪贴板里的文字贴进光标处。 */
async function pasteInto(field: HTMLElement) {
  field.focus({ preventScroll: true });
  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch {
    text = '';
  }
  if (!text) {
    document.execCommand('paste');
    return;
  }
  insertText(field, text);
}

/**
 * 全局右键处理：
 *  - 屏蔽 WebView 自带的右键菜单（重新载入 / 检查元素那套）；
 *  - 文本框里换成自己的编辑菜单（剪切 / 复制 / 粘贴 / 全选）。
 *
 * 组件自己接管了右键的地方（三维视图、方块库……）会在 React 的
 * onContextMenu 里 preventDefault，事件到这里时 defaultPrevented 已经
 * 是 true，直接放行，不再重复接管。
 */
export function GlobalContextMenu() {
  const [target, setTarget] = useState<EditTarget | null>(null);
  const counter = useRef(0);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const node = event.target;
      if (!(node instanceof HTMLElement)) return;
      const field = node.closest<HTMLElement>('input, textarea, [contenteditable]');
      if (!field) return;
      const editable = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field.isContentEditable;
      if (!editable) return;
      counter.current += 1;
      setTarget({ id: counter.current, x: event.clientX, y: event.clientY, field, selected: selectionOf(field) });
    };
    document.addEventListener('contextmenu', onContextMenu);
    return () => document.removeEventListener('contextmenu', onContextMenu);
  }, []);

  if (!target) return null;
  const { field, selected } = target;
  const items: ContextMenuEntry[] = [
    { key: 'cut', label: '剪切', icon: <Icon name="scissors" />, disabled: !selected, onSelect: () => { void cutSelection(field, selected); } },
    { key: 'copy', label: '复制', icon: <Icon name="copy" />, disabled: !selected, onSelect: () => { void copySelection(field, selected); } },
    { key: 'paste', label: '粘贴', icon: <Icon name="clipboard-paste" />, onSelect: () => { void pasteInto(field); } },
    { key: 'sep', separator: true },
    {
      key: 'select-all', label: '全选', icon: <Icon name="box-select" />, onSelect: () => {
        field.focus({ preventScroll: true });
        if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.select();
        else document.execCommand('selectAll');
      },
    },
  ];

  return <ContextMenu key={target.id} x={target.x} y={target.y} items={items} onClose={() => setTarget(null)} />;
}
