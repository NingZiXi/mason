let running: ViewTransition | null = null;

/** Spread a skin from the clicked card instead of swapping the page at once.
 * Always applies the skin, with or without View Transition support. */
export async function rippleSkin(origin: { x: number; y: number }, apply: () => void | Promise<void>): Promise<void> {
  const root = document.documentElement;
  if (typeof document.startViewTransition !== 'function') { await apply(); return; }
  running?.skipTransition();
  root.classList.add('skin-rippling');
  const current = document.startViewTransition(apply);
  running = current;
  void current.ready.then(() => {
    const radius = Math.hypot(Math.max(origin.x, innerWidth - origin.x), Math.max(origin.y, innerHeight - origin.y));
    const at = `${origin.x}px ${origin.y}px`;
    root.animate({ clipPath: [`circle(0px at ${at})`, `circle(${radius}px at ${at})`] },
      { duration: 620, easing: 'cubic-bezier(.45, 0, .2, 1)', fill: 'both', pseudoElement: '::view-transition-new(root)' });
  }).catch(() => { /* Skipped by a newer choice; the skin itself is applied. */ });
  await current.finished.catch(() => {});
  if (running !== current) return;
  running = null;
  root.classList.remove('skin-rippling');
}
