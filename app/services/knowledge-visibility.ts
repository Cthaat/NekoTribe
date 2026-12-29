// pagehide/pageshow also cover back-forward cache restores where the Vue tree stays mounted.
export function watchKnowledgeVisibility(
  page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>,
  host: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  change: (hidden: boolean) => void
) {
  let away = false;
  let last: boolean | undefined;
  function sync() {
    const hidden = away || page.hidden;
    if (hidden === last) return;
    last = hidden;
    change(hidden);
  }
  function hide() { away = true; sync(); }
  function show() { away = false; sync(); }
  page.addEventListener('visibilitychange', sync);
  host.addEventListener('pagehide', hide);
  host.addEventListener('pageshow', show);
  sync();
  return () => {
    page.removeEventListener('visibilitychange', sync);
    host.removeEventListener('pagehide', hide);
    host.removeEventListener('pageshow', show);
  };
}
