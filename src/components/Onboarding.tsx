import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { actionsView, mcpView, onboardingView } from '../editor/editor-view.ts';
import { mcpPrompt } from '../editor/mcp-prompt.ts';
import { TOUR_STEPS } from '../editor/onboarding.ts';
import type { TourPlacement } from '../editor/onboarding.ts';
import { Icon } from './Icon.tsx';

/** 一块矩形区域，用视口坐标表示。 */
interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 卡片与高亮区域之间的距离。 */
const CARD_GAP = 14;
/** 卡片离窗口边缘至少留出的距离。 */
const EDGE_PAD = 16;
/** 高亮区域向外扩出的描边宽度。 */
const SPOT_PAD = 6;

function rectOf(element: Element): Rect {
  const box = element.getBoundingClientRect();
  return { x: box.left, y: box.top, width: box.width, height: box.height };
}

function inflate(rect: Rect, pad: number): Rect {
  return { x: rect.x - pad, y: rect.y - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 };
}

/** 两块区域重叠的面积。 */
function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 卡片摆在高亮区域某一侧时的位置。 */
function positionFor(side: Exclude<TourPlacement, 'center'>, anchor: Rect, card: { width: number; height: number }): Rect {
  switch (side) {
    case 'right': return { x: anchor.x + anchor.width + CARD_GAP, y: anchor.y, width: card.width, height: card.height };
    case 'left': return { x: anchor.x - CARD_GAP - card.width, y: anchor.y, width: card.width, height: card.height };
    case 'bottom': return { x: anchor.x, y: anchor.y + anchor.height + CARD_GAP, width: card.width, height: card.height };
    default: return { x: anchor.x, y: anchor.y - CARD_GAP - card.height, width: card.width, height: card.height };
  }
}

/** 首选方向打不开时的退让顺序。 */
const sideOrder: Record<Exclude<TourPlacement, 'center'>, Exclude<TourPlacement, 'center'>[]> = {
  right: ['right', 'left', 'bottom', 'top'],
  left: ['left', 'right', 'bottom', 'top'],
  top: ['top', 'bottom', 'right', 'left'],
  bottom: ['bottom', 'top', 'right', 'left'],
};

/** 把卡片放到高亮区域旁边：先按首选方向，放不下就退让，最后夹回窗口内。 */
function placeCard(anchor: Rect, card: { width: number; height: number }, placement: TourPlacement): Rect {
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (placement === 'center') {
    return { x: Math.round((width - card.width) / 2), y: Math.round((height - card.height) / 2), width: card.width, height: card.height };
  }
  const fits = (rect: Rect) => rect.x >= EDGE_PAD && rect.y >= EDGE_PAD
    && rect.x + rect.width <= width - EDGE_PAD && rect.y + rect.height <= height - EDGE_PAD;
  const order = sideOrder[placement];
  for (const side of order) {
    const candidate = positionFor(side, anchor, card);
    if (fits(candidate) && overlapArea(candidate, anchor) === 0) return candidate;
  }
  // 都放不下：挑与高亮区域重叠最少的一侧，再夹回窗口内。
  let best = positionFor(order[0], anchor, card);
  let bestOverlap = Infinity;
  for (const side of order) {
    const candidate = positionFor(side, anchor, card);
    const area = overlapArea(candidate, anchor);
    if (area < bestOverlap) { bestOverlap = area; best = candidate; }
  }
  return {
    x: Math.round(clamp(best.x, EDGE_PAD, width - card.width - EDGE_PAD)),
    y: Math.round(clamp(best.y, EDGE_PAD, height - card.height - EDGE_PAD)),
    width: card.width,
    height: card.height,
  };
}

/**
 * 界面引导：聚光当前步骤对应的区域，用一张卡片讲清楚这一步的操作。
 */
export function Onboarding() {
  const { open, step } = onboardingView.useValue();
  const actions = actionsView.useValue();
  const mcp = mcpView.useValue();
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ spot: Rect | null; card: Rect } | null>(null);
  const [copied, setCopied] = useState(false);
  const index = Math.min(Math.max(step, 0), TOUR_STEPS.length - 1);
  const current = TOUR_STEPS[index];
  const last = TOUR_STEPS.length - 1;
  const prompt = current.prompt ? mcpPrompt(mcp.url) : '';

  useLayoutEffect(() => {
    if (!open) { setLayout(null); return; }
    const measure = () => {
      const card = cardRef.current;
      if (!card) return;
      const target = current.target ? document.querySelector(current.target) : null;
      const anchor = target ? rectOf(target) : null;
      const size = { width: card.offsetWidth, height: card.offsetHeight };
      const cardRect = anchor ? placeCard(anchor, size, current.placement)
        : placeCard({ x: 0, y: 0, width: 0, height: 0 }, size, 'center');
      setLayout({ spot: anchor ? inflate(anchor, SPOT_PAD) : null, card: cardRect });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, index, current]);

  useEffect(() => {
    if (!open) return;
    rootRef.current?.focus();
  }, [open, index]);

  if (!open) return null;

  function go(next: number) {
    onboardingView.patch({ step: Math.min(Math.max(next, 0), last) });
    setCopied(false);
  }

  function close() {
    actions['onboarding-finish']?.();
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (error) { /* 剪贴板不可用时保持原样，不打断引导。 */ }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(); return; }
    if (event.key === 'ArrowRight') { event.stopPropagation(); event.preventDefault(); go(index + 1); return; }
    if (event.key === 'ArrowLeft') { event.stopPropagation(); event.preventDefault(); go(index - 1); }
  }

  return (
    <div className="tour" role="dialog" aria-modal="true" aria-labelledby="tour-title" ref={rootRef} tabIndex={-1}
      onKeyDown={onKeyDown} onMouseDown={event => event.preventDefault()}>
      <div className="tour-blocker"></div>
      {layout?.spot
        ? <div className="tour-spot" style={{ left: layout.spot.x, top: layout.spot.y, width: layout.spot.width, height: layout.spot.height }}></div>
        : <div className="tour-dim"></div>}
      <div className="tour-card" ref={cardRef} style={{ left: layout?.card.x ?? 0, top: layout?.card.y ?? 0, opacity: layout ? 1 : 0 }}>
        <div className="tour-card-head">
          <span className="tour-count t-num">{index + 1} / {TOUR_STEPS.length}</span>
          <button type="button" className="icon-btn icon-btn-sm" onClick={close} aria-label="结束引导"><Icon name="x" /></button>
        </div>
        <h2 className="tour-title" id="tour-title">{current.title}</h2>
        <p className="tour-body">{current.body}</p>
        {current.items && <ul className="tour-list">{current.items.map(item => <li key={item}>{item}</li>)}</ul>}
        {current.keys && <div className="tour-keys">{current.keys.map(key => <kbd className="key" key={key}>{key}</kbd>)}</div>}
        {current.prompt && <div className="tour-prompt">
          <pre className="tour-prompt-text">{prompt}</pre>
          <button type="button" className="btn" onClick={copyPrompt}><Icon name="copy" />{copied ? '已复制' : '复制提示词'}</button>
        </div>}
        <div className="tour-dots">
          {TOUR_STEPS.map((entry, dot) => <button type="button" key={entry.id} className={`tour-dot${dot === index ? ' active' : ''}`}
            onClick={() => go(dot)} aria-label={`第 ${dot + 1} 步：${entry.title}`} aria-current={dot === index}></button>)}
        </div>
        <div className="tour-foot">
          <button type="button" className="btn btn-ghost" onClick={() => go(index - 1)} disabled={index === 0}>上一步</button>
          <div className="tour-foot-actions">
            <button type="button" className="btn btn-ghost" onClick={close}>跳过</button>
            <button type="button" className="btn btn-primary" onClick={() => index === last ? close() : go(index + 1)}>{index === last ? '开始搭建' : '下一步'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
