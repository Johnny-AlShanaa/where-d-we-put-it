// The moves engine as a hook: everything the page shows, and everything it can do.
import { useEffect, useMemo, useState } from 'react';
import { createMoveStore } from './moves.js';

export function useMove(source) {
  const store = useMemo(() => createMoveStore(source, {
    storage: (() => { try { return window.localStorage; } catch { return null; } })(),
    visible: () => document.visibilityState !== 'hidden',
  }), [source]);
  const [state, setState] = useState(() => store.get());
  useEffect(() => {
    const off = store.subscribe(() => setState(store.get()));
    const wake = () => { if (document.visibilityState !== 'hidden') store.wake(); };
    store.start();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      off();
      store.stop();
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [store]);
  return { ...state, ...store.actions };
}
