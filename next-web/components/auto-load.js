// Loads the next page of a list when its end (the "もっと見る" area) comes near the visible part of the page.
// After a failed load, automatic loading stops until resume() (the "もっと見る" button) is called.
export function createAutoLoader({ scroller, target, canLoad, load, distance = 200 }) {
  let blocked = false;
  let disposed = false;
  let frame = 0;

  function nearView() {
    if (!target.isConnected || target.getClientRects().length === 0) return false;
    const rect = target.getBoundingClientRect();
    const bounds = scroller.getBoundingClientRect();
    return rect.bottom >= bounds.top - distance && rect.top <= bounds.bottom + distance;
  }

  function run() {
    frame = 0;
    if (disposed || blocked || !canLoad() || !nearView()) return;
    load();
  }

  // Call after each render or load: a short list may still leave the end in view.
  function check() {
    if (disposed || frame) return;
    frame = window.requestAnimationFrame(run);
  }

  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) check();
    }, { root: scroller, rootMargin: `${distance}px 0px`, threshold: 0 })
    : null;
  if (observer) observer.observe(target);
  else scroller.addEventListener('scroll', check, { passive: true });

  return {
    check,
    block() { blocked = true; },
    resume() { blocked = false; },
    dispose() {
      disposed = true;
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      scroller.removeEventListener('scroll', check);
    }
  };
}
