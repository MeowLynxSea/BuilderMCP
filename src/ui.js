import { Check, CircleAlert, createElement, Info, X } from 'lucide';

const MAX_VISIBLE = 5;
const DURATIONS = { info: 3200, success: 3000, warning: 4500, danger: 6500 };
const EXIT_FALLBACK = 300;

function icon(node, size) {
  const svg = createElement(node, { 'aria-hidden': 'true' });
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  return svg;
}

/* ============ Toast 堆栈 ============
 * 右下角堆栈：新的从下方滑入，关闭时行高塌缩（1fr→0fr），退出动画播完
 * （animationend）才移除 DOM，邻近通知跟着回弹而不跳变。 */

const toastStack = document.getElementById('toast-stack');
const toasts = new Set();

/**
 * 推送一条通知。`duration` 为 0 时是持续任务卡片（带进度条），只能由调用方
 * 关闭。返回句柄：update({ stage, name, ratio }) 更新进度，close() 关闭。
 */
export function notify({ title, message = '', kind = 'info', duration, wide = false, progress = false }) {
  const lifespan = duration ?? DURATIONS[kind] ?? DURATIONS.info;
  const card = document.createElement('div');
  card.className = `t-toast kind-${kind}`;
  card.setAttribute('role', kind === 'danger' ? 'alert' : 'status');
  card.classList.toggle('toast-wide', wide);

  const glyph = document.createElement('span');
  glyph.className = 't-toast-icon';
  glyph.append(icon(kind === 'success' ? Check : kind === 'info' ? Info : CircleAlert, 14));
  const content = document.createElement('div');
  content.className = 't-toast-content';
  const heading = document.createElement('div');
  heading.className = 't-toast-title';
  heading.textContent = title;
  content.append(heading);
  if (message) {
    const detail = document.createElement('div');
    detail.className = 't-toast-message';
    detail.textContent = message;
    content.append(detail);
  }

  const row = document.createElement('div');
  row.className = 't-toast-row';
  row.append(glyph, content);
  card.append(row);

  const entry = { card, closing: false, onCancel: null };

  if (progress) {
    const stage = document.createElement('span');
    stage.className = 'toast-progress-stage';
    const name = document.createElement('span');
    name.className = 'toast-progress-name';
    const meta = document.createElement('div');
    meta.className = 'toast-progress-meta';
    meta.append(stage, name);
    const fill = document.createElement('span');
    fill.className = 'toast-progress-fill';
    const track = document.createElement('span');
    track.className = 'toast-progress-bar indeterminate';
    track.append(fill);
    const bar = document.createElement('div');
    bar.className = 'toast-progress';
    bar.append(meta, track);
    content.append(bar);
    entry.update = ({ stage: nextStage, name: nextName, ratio }) => {
      if (nextStage !== undefined) stage.textContent = nextStage;
      if (nextName !== undefined) name.textContent = nextName;
      if (ratio === null) track.classList.add('indeterminate');
      else if (ratio !== undefined) {
        track.classList.remove('indeterminate');
        fill.style.width = `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
      }
    };
  }

  if (lifespan > 0) {
    // 底部倒计时细线：消失时间可预期。
    const line = document.createElement('span');
    line.className = 't-toast-progress';
    line.setAttribute('aria-hidden', 'true');
    line.style.animationDuration = `${lifespan}ms`;
    card.append(line);
  }
  if (!message && !progress) card.classList.add('toast-compact');

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 't-toast-close';
  close.setAttribute('aria-label', '关闭');
  close.append(icon(X, 12));
  close.addEventListener('click', () => {
    entry.onCancel?.();
    dismissToast(entry);
  });
  row.append(close);

  card.addEventListener('animationend', event => {
    if (entry.closing && event.animationName.endsWith('toast-out')) removeToast(entry);
  });
  toasts.add(entry);
  toastStack.append(card);
  for (const item of [...toasts].filter(item => !item.closing).slice(0, -MAX_VISIBLE)) dismissToast(item);
  if (lifespan > 0) entry.timer = setTimeout(() => dismissToast(entry), lifespan);

  return {
    update: entry.update ?? (() => {}),
    close: () => dismissToast(entry),
    set onCancel(action) { entry.onCancel = action; },
  };
}

function dismissToast(entry) {
  if (entry.closing) return;
  clearTimeout(entry.timer);
  // 退出帧保留在原位：行高塌缩让邻近卡片连续回弹。
  entry.closing = true;
  entry.card.classList.add('is-closing');
  // 动画事件丢失（降级媒体查询、标签页休眠）时的兜底卸载。
  entry.fallback = setTimeout(() => removeToast(entry), EXIT_FALLBACK);
}

function removeToast(entry) {
  clearTimeout(entry.fallback);
  toasts.delete(entry);
  entry.card.remove();
}

/** 编辑器通知：成功 / 失败各一种。 */
export function toast(message, error = false) {
  return notify({ title: message, kind: error ? 'danger' : 'success', wide: error });
}

/* ============ 模态框 ============
 * 原生 <dialog> 负责模态与焦点圈定；关闭时先播退出动画（遮罩淡出 + 卡片
 * 下沉），卡片动画结束才真正 close()，元素不瞬移消失。 */

const closingTokens = new WeakMap();

export function openDialog(dialog) {
  clearTimeout(closingTokens.get(dialog)?.timer);
  closingTokens.delete(dialog);
  delete dialog.dataset.state;
  if (!dialog.open) dialog.showModal();
}

export function closeDialog(dialog, returnValue) {
  if (!dialog.open || closingTokens.has(dialog)) return;
  const token = {};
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
      if (event.target.closest('[data-close]')) closeDialog(dialog);
    });
    dialog.addEventListener('submit', event => {
      const form = event.target;
      if (form.method !== 'dialog') return;
      event.preventDefault();
      closeDialog(dialog, event.submitter?.value);
    });
  }
}

/* ============ 分段控件 ============
 * macOS 分段：拇指是单个共享元素，切换时从旧选项滑到新选项。 */

const valueOf = item => Object.values(item.dataset)[0];

export function bindSegmented(element, onChange) {
  const thumb = element.querySelector('.t-seg-thumb');
  const items = [...element.querySelectorAll('.t-seg-item')];
  // emit=false 用于程序化回填：不触发 onChange，避免「刷新 → change → 刷新」的回路。
  const select = (item, focus = false, emit = true) => {
    const index = Math.max(0, items.indexOf(item));
    for (const option of items) {
      const active = option === item;
      option.setAttribute('aria-pressed', String(active));
      option.tabIndex = active ? 0 : -1;
    }
    if (thumb) thumb.style.transform = `translateX(${index * 100}%)`;
    if (focus) item.focus();
    if (emit) onChange?.(valueOf(item));
  };
  if (thumb) {
    thumb.style.width = `calc((100% - 4px) / ${items.length})`;
    const active = items.findIndex(item => item.getAttribute('aria-pressed') === 'true');
    if (active >= 0) thumb.style.transform = `translateX(${active * 100}%)`;
  }
  element.addEventListener('click', event => {
    const item = event.target.closest('.t-seg-item');
    if (item && !item.disabled) select(item);
  });
  element.addEventListener('keydown', event => {
    const current = items.indexOf(document.activeElement);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (step === undefined && event.key !== 'Home' && event.key !== 'End') return;
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + step + items.length) % items.length;
    select(items[next], true);
  });
  return {
    set: value => select(items.find(item => valueOf(item) === value) ?? items[0], false, false),
    items,
  };
}

/* ============ 滑杆 ============ */

/** 轨道填充进度用渐变绘制；`formatter` 把数值转成标签文字。 */
export function paintSlider(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const ratio = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 100;
  const at = Math.round(Math.min(100, Math.max(0, ratio)));
  input.style.background = `linear-gradient(to right, var(--accent) ${at}%, var(--bg-sunken) ${at}%)`;
}

/** 绑定「− 滑杆 +」整行：步进按钮读取 data-slider-step / data-slider-target。 */
export function bindSliderRows(root, onInput) {
  for (const button of root.querySelectorAll('[data-slider-step]')) {
    button.addEventListener('click', () => {
      const target = document.getElementById(button.dataset.sliderTarget);
      if (!target) return;
      target.value = String(Math.min(Number(target.max), Math.max(Number(target.min), Number(target.value) + Number(button.dataset.sliderStep))));
      target.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  for (const slider of root.querySelectorAll('.t-slider')) {
    slider.addEventListener('input', () => onInput(slider));
  }
}

/** 开始一项持续任务的通知，返回可更新进度、可关闭的句柄。 */
export function runningTask(title) {
  return notify({ title, kind: 'info', duration: 0, progress: true });
}
