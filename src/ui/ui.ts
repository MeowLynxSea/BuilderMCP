import { notify } from '../components/ToastStack.tsx';

export { notify };
const EXIT_FALLBACK = 300;

/** 编辑器通知：成功 / 失败各一种。 */
export function toast(message: string, error = false) {
  return notify({ title: message, kind: error ? 'danger' : 'success', wide: error });
}

/* ============ 模态框 ============
 * 原生 <dialog> 负责模态与焦点圈定；关闭时先播退出动画（遮罩淡出 + 卡片
 * 下沉），卡片动画结束才真正 close()，元素不瞬移消失。 */

/** The token that marks a dialog as closing, and the timer that ends it. */
interface ClosingToken {
  timer?: number;
}

const closingTokens = new WeakMap<HTMLDialogElement, ClosingToken>();

export function openDialog(dialog: HTMLDialogElement) {
  clearTimeout(closingTokens.get(dialog)?.timer);
  closingTokens.delete(dialog);
  delete dialog.dataset.state;
  if (!dialog.open) dialog.showModal();
}

export function closeDialog(dialog: HTMLDialogElement, returnValue?: string) {
  if (!dialog.open || closingTokens.has(dialog)) return;
  const token: ClosingToken = {};
  closingTokens.set(dialog, token);
  dialog.dataset.state = 'closing';
  const finish = () => {
    clearTimeout(token.timer);
    if (closingTokens.get(dialog) !== token) return;
    closingTokens.delete(dialog);
    delete dialog.dataset.state;
    dialog.close(returnValue);
  };
  // 卡片的退出动画比遮罩晚结束（180ms > 120ms）：只认 card-out，
  // 遮罩先到的 animationend 不能触发关闭，也不能撤掉监听。
  token.timer = setTimeout(finish, EXIT_FALLBACK + 150);
  dialog.addEventListener('animationend', function onEnd(event) {
    if (event.animationName.endsWith('modal-card-out')) {
      dialog.removeEventListener('animationend', onEnd);
      finish();
    }
  });
}

export function bindDialogs() {
  for (const dialog of document.querySelectorAll('dialog')) {
    // Esc、点遮罩、关闭按钮统一走带退出动画的关闭。
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closeDialog(dialog);
    });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside) closeDialog(dialog);
    });
    dialog.addEventListener('click', event => {
      if ((event.target as Element).closest('[data-close]')) closeDialog(dialog);
    });
    dialog.addEventListener('submit', event => {
      const form = event.target as HTMLFormElement;
      if (form.method !== 'dialog') return;
      event.preventDefault();
      closeDialog(dialog, (event.submitter as HTMLButtonElement | null)?.value);
    });
  }
}

/** 开始一项持续任务的通知，返回可更新进度、可关闭的句柄。 */
export function runningTask(title: string) {
  return notify({ title, kind: 'info', duration: 0, progress: true });
}
