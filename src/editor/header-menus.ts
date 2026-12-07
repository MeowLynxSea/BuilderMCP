/** A menu element that remembers whether it is playing its exit animation. */
interface MenuElement extends HTMLElement {
  closing?: { timer?: number } | null;
}

/** The menu that is open, and the button that opened it. */
interface ActiveMenu {
  trigger: HTMLButtonElement;
  menu: MenuElement;
}

export function bindHeaderMenus(bar: HTMLElement) {
  const document = bar.ownerDocument;
  const triggers = [...bar.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')];
  const menus = new Map<HTMLButtonElement, MenuElement>(triggers.map(trigger =>
    [trigger, document.getElementById(trigger.getAttribute('aria-controls')!) as MenuElement] as [HTMLButtonElement, MenuElement]));
  let active: ActiveMenu | undefined;

  for (const menu of menus.values()) {
    for (const button of menu.querySelectorAll('button')) {
      button.tabIndex = -1;
      if (!button.hasAttribute('role')) button.setAttribute('role', 'menuitem');
    }
  }

  function position() {
    if (!active) return;
    const { trigger, menu } = active;
    const anchor = trigger.getBoundingClientRect();
    const left = trigger.closest('.export-dropdown') ? anchor.right - menu.offsetWidth : anchor.left;
    const rightLimit = document.documentElement.clientWidth - menu.offsetWidth - 8;
    menu.style.left = `${Math.max(8, Math.min(rightLimit, left))}px`;
    menu.style.top = `${anchor.bottom + 6}px`;
  }

  function close(focus = false): boolean {
    if (!active) return false;
    const { trigger, menu } = active;
    active = undefined;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus({ preventScroll: true });
    // 退出也要运动：菜单保持挂载播退出动画，结束后才隐藏。
    const token: { timer?: number } = {};
    menu.closing = token;
    const finish = () => {
      clearTimeout(token.timer);
      if (menu.closing !== token) return;
      menu.closing = null;
      delete menu.dataset.state;
      menu.hidden = true;
    };
    token.timer = setTimeout(finish, 200);
    menu.addEventListener('animationend', function onEnd(event) {
      menu.removeEventListener('animationend', onEnd);
      if (event.animationName.endsWith('context-menu-out')) finish();
    });
    return true;
  }

  function choices(): HTMLButtonElement[] {
    return [...active!.menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(button => button.getClientRects().length);
  }

  function open(trigger: HTMLButtonElement | null | undefined, last = false) {
    close();
    const menu = menus.get(trigger as HTMLButtonElement) as MenuElement;
    // 退出动画未播完就重新打开：取消这次退出，直接回到打开态。
    clearTimeout(menu.closing?.timer);
    menu.closing = null;
    delete menu.dataset.state;
    active = { trigger: trigger as HTMLButtonElement, menu };
    menu.hidden = false;
    trigger!.setAttribute('aria-expanded', 'true');
    position();
    (choices().at(last ? -1 : 0) ?? trigger as HTMLElement).focus({ preventScroll: true });
  }

  bar.addEventListener('click', event => {
    const button = (event.target as Element).closest('button');
    if (menus.has(button as HTMLButtonElement)) {
      if (active?.trigger === button) close(true);
      else open(button);
    } else if (active && button?.closest('[role="menu"]') === active.menu) {
      close(true);
    }
  }, true);

  bar.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const { key, target } = event;
    if (menus.has(target as HTMLButtonElement) && (key === 'ArrowDown' || key === 'ArrowUp')) {
      event.preventDefault();
      open(target as HTMLButtonElement, key === 'ArrowUp');
      return;
    }
    if (!active) return;
    if (key === 'Tab') {
      close(true);
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const index = triggers.indexOf(active.trigger) + (key === 'ArrowLeft' ? -1 : 1);
      event.preventDefault();
      open(triggers.at(index % triggers.length));
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const buttons = choices();
    const index = buttons.indexOf(target as HTMLButtonElement) + (key === 'ArrowUp' ? -1 : 1);
    const next = key === 'Home' ? buttons[0] : key === 'End' ? buttons.at(-1) : buttons.at(index % buttons.length);
    next?.focus();
  });

  for (const type of ['pointerdown', 'focusin']) {
    document.addEventListener(type, event => {
      if (active && !active.trigger.parentElement!.contains(event.target as Node)) close();
    });
  }
  document.defaultView!.addEventListener('resize', position);
  return { open, close };
}
