// Where the agent panel sits. Like the browser's devtools it is docked to one
// side of the workspace and takes its room from the editors, so it never
// covers them or the time slider. Side and size are remembered per browser.
const SIDE_KEY = 'studioagent-dock';
const SIZE_KEY = { height: 'studioagent-dock-height', width: 'studioagent-dock-width' };
const SIDES = ['left', 'bottom', 'right'];
const MIN_SIZE = 140;
const KEY_STEP = 24;

const load = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };

export function initDock(shadow) {
  const workspace = shadow.getElementById('workspace');
  const panel = shadow.getElementById('studioagentpanel');
  const resizer = shadow.getElementById('studioagentresizer');
  const log = shadow.getElementById('studioagentlog');
  const buttons = [...panel.querySelectorAll('[data-dock-side]')];

  const dimension = () => (workspace.dataset.dock === 'bottom' ? 'height' : 'width');

  const setSize = (dim, px) => {
    // the CSS caps it relative to the workspace as well, for when the window shrinks
    const size = Math.round(Math.max(MIN_SIZE, Math.min(px, workspace.getBoundingClientRect()[dim] * 0.8)));
    panel.style.setProperty(`--dock-${dim}`, `${size}px`);
    return size;
  };

  const setSide = (side) => {
    workspace.dataset.dock = side;
    resizer.setAttribute('aria-orientation', side === 'bottom' ? 'horizontal' : 'vertical');
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.dockSide === side));
    log.scrollTop = log.scrollHeight;
  };

  for (const dim of ['height', 'width']) {
    const saved = Number(load(SIZE_KEY[dim]));
    if (saved >= MIN_SIZE) panel.style.setProperty(`--dock-${dim}`, `${saved}px`);
  }
  const savedSide = load(SIDE_KEY);
  setSide(SIDES.includes(savedSide) ? savedSide : 'bottom');

  for (const b of buttons) {
    b.addEventListener('click', () => { setSide(b.dataset.dockSide); store(SIDE_KEY, b.dataset.dockSide); });
  }

  // Drag the edge facing the editors.
  const sizeAt = (e) => {
    const r = workspace.getBoundingClientRect();
    if (workspace.dataset.dock === 'bottom') return r.bottom - e.clientY;
    return workspace.dataset.dock === 'left' ? e.clientX - r.left : r.right - e.clientX;
  };
  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!resizer.hasPointerCapture(e.pointerId)) return;
    const dim = dimension();
    store(SIZE_KEY[dim], setSize(dim, sizeAt(e)));
  });
  resizer.addEventListener('keydown', (e) => {
    const grow = { bottom: 'ArrowUp', left: 'ArrowRight', right: 'ArrowLeft' }[workspace.dataset.dock];
    const shrink = { bottom: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' }[workspace.dataset.dock];
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    const dim = dimension();
    const size = panel.getBoundingClientRect()[dim] + (e.key === grow ? KEY_STEP : -KEY_STEP);
    store(SIZE_KEY[dim], setSize(dim, size));
  });
}
