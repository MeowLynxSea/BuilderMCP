import { accentHex, appearance, resetAppearance, setAppearance, subscribe } from './appearance.js';
import { desktop } from './desktop.js';
import { bindSegmented, bindSliderRows, notify, openDialog, paintSlider } from './ui.js';

const byId = id => document.getElementById(id);
const dialog = byId('app-settings-dialog');
const nav = byId('settings-nav');
const navItems = [...nav.querySelectorAll('.st-nav-item')];
const panels = [...dialog.querySelectorAll('[data-panel]')];
const indicator = nav.querySelector('.st-nav-indicator');
const sliderKeys = {
  'settings-live-intensity': 'liveIntensity',
};
const panelHooks = new Map();
let category = 'appearance';
let requested = null;
let backgroundSegment;

/** 登记分类面板打开前的准备回调（由编辑器主模块填充动态选项）。 */
export function registerPanel(name, prepare) {
  panelHooks.set(name, prepare);
}

/** 记录下次打开时定位的分类（菜单项深链）。 */
export function requestCategory(name) {
  requested = name;
}

function placeIndicator() {
  const item = navItems.find(button => button.dataset.category === category) ?? navItems[0];
  indicator.style.transform = `translateY(${item.offsetTop}px)`;
  indicator.style.height = `${item.offsetHeight}px`;
}

function show(name, focus = false) {
  category = navItems.some(item => item.dataset.category === name) ? name : 'appearance';
  for (const item of navItems) {
    const active = item.dataset.category === category;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
    item.tabIndex = active ? 0 : -1;
    if (active) {
      item.scrollIntoView({ block: 'nearest' });
      if (focus) item.focus();
    }
  }
  for (const panel of panels) panel.hidden = panel.dataset.panel !== category;
  placeIndicator();
  panelHooks.get(category)?.();
}

function render() {
  if (dialog.open) placeIndicator();
  for (const card of byId('theme-cards').querySelectorAll('.theme-card')) {
    card.classList.toggle('active', card.dataset.themeId === appearance.theme);
    card.setAttribute('aria-pressed', String(card.dataset.themeId === appearance.theme));
  }
  byId('settings-font-size').value = String(appearance.fontSize);
  paintSlider(byId('settings-font-size'));
  byId('font-size-label').textContent = `界面字号：${appearance.fontSize}`;
  byId('font-size-minus').disabled = appearance.fontSize <= 12;
  byId('font-size-plus').disabled = appearance.fontSize >= 20;

  // 自定义强调色（非预设的十六进制值）时高亮取色器。
  const custom = accentHex(appearance.accent) && appearance.accent !== 'theme';
  for (const swatch of byId('accent-swatches').querySelectorAll('[data-accent]')) {
    const active = swatch.dataset.accent === appearance.accent;
    swatch.classList.toggle('active', active);
    swatch.setAttribute('aria-pressed', String(active));
  }
  const picker = byId('accent-custom');
  picker.classList.toggle('active', Boolean(custom));
  picker.value = custom ? appearance.accent : '#4c8dff';

  backgroundSegment?.set(appearance.backgroundMode);
  byId('background-live-fields').hidden = appearance.backgroundMode !== 'live';
  byId('settings-live-intensity').value = String(appearance.liveIntensity);
  for (const id of Object.keys(sliderKeys)) paintSlider(byId(id));
  byId('live-intensity-label').textContent = `模糊浓度：${appearance.liveIntensity}`;
  byId('settings-material').checked = appearance.material === 'frosted';
  byId('material-label').textContent = appearance.material === 'frosted' ? '磨砂：开' : '磨砂：关';
}

/** 外观改动即时生效；存储失败时提示并刷新回真实状态。 */
function change(patch) {
  try { setAppearance(patch); }
  catch (error) {
    notify({
      title: '无法保存外观设置。', kind: 'danger',
      message: error instanceof Error ? error.message : String(error),
    });
    render();
  }
}

/** 打开偏好设置，可指定初始分类。 */
export function showPreferences(name) {
  show(requested ?? name ?? category);
  requested = null;
  render();
  openDialog(dialog);
  // 对话框打开后才有尺寸，指示器此时落位。
  placeIndicator();
  requestAnimationFrame(() => nav.classList.add('t-ready'));
}

export function initPreferences() {
  // 托管模式没有自己的窗口，实时背景（系统材质）无从谈起。
  const liveItem = byId('background-mode').querySelector('[data-background="live"]');
  if (liveItem) liveItem.disabled = !desktop;

  byId('theme-cards').addEventListener('click', event => {
    const card = event.target.closest('.theme-card');
    if (card) change({ theme: card.dataset.themeId });
  });
  byId('settings-font-size').addEventListener('input', event => change({ fontSize: Number(event.target.value) }));
  byId('font-size-minus').addEventListener('click', () => change({ fontSize: appearance.fontSize - 1 }));
  byId('font-size-plus').addEventListener('click', () => change({ fontSize: appearance.fontSize + 1 }));
  byId('accent-swatches').addEventListener('click', event => {
    const swatch = event.target.closest('[data-accent]');
    if (swatch) change({ accent: swatch.dataset.accent });
  });
  byId('accent-custom').addEventListener('input', event => change({ accent: event.target.value }));

  backgroundSegment = bindSegmented(byId('background-mode'), value => change({ backgroundMode: value }));
  bindSliderRows(dialog, slider => {
    const key = sliderKeys[slider.id];
    if (key) change({ [key]: Number(slider.value) });
    paintSlider(slider);
  });
  byId('settings-material').addEventListener('change', event => change({ material: event.target.checked ? 'frosted' : 'none' }));
  byId('appearance-reset').addEventListener('click', () => {
    try {
      resetAppearance();
      notify({ title: '外观已恢复默认', kind: 'success' });
    } catch (error) {
      notify({ title: '无法保存外观设置。', kind: 'danger', message: error instanceof Error ? error.message : String(error) });
      render();
    }
  });

  nav.addEventListener('click', event => {
    const item = event.target.closest('.st-nav-item');
    if (item) show(item.dataset.category);
  });
  // 分类导航支持方向键 / Home / End 移动（roving tabindex，选中行是唯一 Tab 停靠点）。
  nav.addEventListener('keydown', event => {
    const current = navItems.indexOf(document.activeElement);
    if (current < 0) return;
    const last = navItems.length - 1;
    const next = {
      ArrowDown: Math.min(last, current + 1), ArrowRight: Math.min(last, current + 1),
      ArrowUp: Math.max(0, current - 1), ArrowLeft: Math.max(0, current - 1), Home: 0, End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    show(navItems[next].dataset.category, true);
  });

  subscribe(render);
  // 首帧落位前不做过渡（分类切换时指示器才滑动）。
  placeIndicator();
}
