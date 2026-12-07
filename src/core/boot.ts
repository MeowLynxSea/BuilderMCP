/**
 * boot.js — 首屏加载层控制。
 *
 * 应用的样式表在开发模式下由 JS 注入，界面结构会先于样式出现；这里用一层
 * 不依赖应用样式的遮罩挡住这段窗口期，等字体与首帧就位后再淡出。
 */

const bootScreen = document.getElementById('boot-screen');

let revealed = false;

/** 撤掉加载层，露出已经完成排版的界面。可重复调用。 */
export function revealApp() {
  if (revealed || !bootScreen) return;
  revealed = true;
  bootScreen.classList.add('is-hidden');
  window.setTimeout(() => bootScreen.remove(), 600);
}

/** 字体就位后再撤遮罩，避免揭幕瞬间的字体替换跳动；最多等 1.5 秒。 */
export async function revealWhenReady() {
  try {
    if (document.fonts?.ready) {
      await Promise.race([
        document.fonts.ready,
        new Promise(resolve => window.setTimeout(resolve, 1500)),
      ]);
    }
    // 再等一帧，确保样式表注入后的重排已经完成。
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  } catch (error) {
    console.error('启动层提前撤除', error);
  }
  revealApp();
}
