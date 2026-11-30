/**
 * The app shell: make the editor behave like a tool rather than a page.
 *
 * Two jobs, both of which exist so the workspace fits the window exactly and
 * every control is reachable without scrolling.
 *
 * ## Measuring the header
 *
 * The workspace is sized `100dvh` minus the header. The header's height is
 * not a constant -- it grows when the language row wraps on a narrow screen,
 * and it changes with the visitor's font size -- so it is measured rather
 * than assumed. Guessing it wrong is not subtle: a few pixels too tall and
 * the page gains a scrollbar it was restructured to remove, a few too short
 * and the bottom of the rail is cut off.
 *
 * ## Tabs
 *
 * The four control groups used to be stacked, which is what pushed export
 * below the fold. Only one is ever in use, so they are tabs.
 *
 * This module owns nothing else. It does not know what any panel contains,
 * and app.js keeps finding its controls by data-attribute exactly as before —
 * a hidden panel's elements are still in the document and still queryable, so
 * nothing downstream has to care which tab is showing.
 */

/** Panels whose controls do nothing until an image is open. */
const NEEDS_IMAGE = new Set(['adjust', 'brush', 'out']);

function measureHeader(root) {
  const header = document.querySelector('header');
  if (!header) return;

  const apply = () => {
    const height = header.getBoundingClientRect().height;
    // Round up: a fractional height left over from a border or a scaled font
    // rounds down into a one-pixel scrollbar, which is exactly the artefact
    // this is here to avoid.
    root.style.setProperty('--app-header', `${Math.ceil(height)}px`);
  };

  apply();

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(apply).observe(header);
  } else {
    window.addEventListener('resize', apply, { passive: true });
  }
}

function setupTabs(app) {
  const bar = app.querySelector('[role="tablist"]');
  if (!bar) return;

  const tabs = [...bar.querySelectorAll('[data-tab]')];
  const panels = new Map(
    [...app.querySelectorAll('[data-tabpanel]')].map((el) => [el.dataset.tabpanel, el]),
  );
  if (!tabs.length || !panels.size) return;

  function select(key, { focus = false } = {}) {
    for (const tab of tabs) {
      const active = tab.dataset.tab === key;
      tab.setAttribute('aria-selected', String(active));
      // Roving tabindex: the tablist is one stop, and the arrow keys move
      // within it. Leaving every tab focusable makes a keyboard user press
      // Tab four times to get past the rail.
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const [name, panel] of panels) panel.hidden = name !== key;
  }

  bar.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (!tab || tab.dataset.disabled === 'true') return;
    select(tab.dataset.tab);
  });

  bar.addEventListener('keydown', (event) => {
    const current = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    if (current === -1) return;

    // Home and End as well as the arrows: the expected set for a tablist.
    let next = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % tabs.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next === null) return;

    event.preventDefault();
    select(tabs[next].dataset.tab, { focus: true });
  });

  /**
   * Dim the tabs that need an image, and leave the first one selected while
   * there is none.
   *
   * `data-has-image` is set by app.js on the same element, so this follows
   * the state the rest of the editor already uses rather than tracking its
   * own idea of whether a photo is open.
   */
  function syncAvailability() {
    const ready = app.dataset.hasImage === 'true';
    for (const tab of tabs) {
      const gated = NEEDS_IMAGE.has(tab.dataset.tab);
      tab.dataset.disabled = String(gated && !ready);
      tab.setAttribute('aria-disabled', String(gated && !ready));
    }
    // If the image is cleared while a gated tab is open, fall back rather
    // than leaving the rail showing controls that cannot do anything.
    if (!ready) {
      const open = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
      if (open && NEEDS_IMAGE.has(open.dataset.tab)) select(tabs[0].dataset.tab);
    }
  }

  syncAvailability();
  new MutationObserver(syncAvailability).observe(app, {
    attributes: true,
    attributeFilter: ['data-has-image'],
  });

  /**
   * Opening an image should land on the controls, not leave the visitor on
   * the panel they already used. Jumping straight to the edge controls is
   * the common next step after a cutout appears.
   */
  let wasReady = app.dataset.hasImage === 'true';
  new MutationObserver(() => {
    const ready = app.dataset.hasImage === 'true';
    if (ready && !wasReady) select('adjust');
    wasReady = ready;
  }).observe(app, { attributes: true, attributeFilter: ['data-has-image'] });
}

export function initShell() {
  const app = document.querySelector('[data-app]');
  measureHeader(document.documentElement);
  if (app) setupTabs(app);
}
