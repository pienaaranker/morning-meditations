// Keeps the screen on while something needs it. iPhones suspend a web app once the
// screen locks or you switch away, which cuts off recordings and requests mid-way.
let holds = 0;
let sentinel = null;

async function acquire() {
  if (sentinel || !navigator.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!holds) { lock.release().catch(() => {}); return; }
    sentinel = lock;
    lock.addEventListener('release', () => { if (sentinel === lock) sentinel = null; });
  } catch {
    // Not supported, or the page isn't visible.
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && holds) acquire();
});

/** Keeps the screen awake until the returned function is called. */
export function keepAwake() {
  holds++;
  acquire();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    if (!holds && sentinel) {
      sentinel.release().catch(() => {});
      sentinel = null;
    }
  };
}
