// A clean stop. On every deploy the host sends SIGTERM to the old server: it takes no new requests, finishes the
// messages it has already accepted (Linq was told "ok", so nobody would send them again), and ends with code 0.

const DEFAULT_MAX_MS = 20_000;

/**
 * @param {{server: {close: (done: () => void) => unknown}, maxMs?: number, exit?: (code: number) => void,
 *          log?: (line: string) => void, setTimer?: Function}} opts
 * @returns {{track: <T>(work: Promise<T>) => Promise<T>, stop: () => Promise<void>, running: () => number}}
 *   `track` remembers one piece of work until it settles and gives the same promise back. `stop` may be called more
 *   than once, only the first call counts. Work that takes longer than `maxMs` is given up.
 */
export function createShutdown({ server, maxMs = DEFAULT_MAX_MS, exit = process.exit, log = console.log, setTimer = setTimeout }) {
  const work = new Set();
  let stopping = null;

  function track(promise) {
    const entry = Promise.resolve(promise).then(
      () => {},
      () => {}, // the caller reports the failure, here it only counts as finished
    );
    work.add(entry);
    entry.then(() => work.delete(entry));
    return promise;
  }

  async function finishAll() {
    // A request that is still open may add work, so look again until nothing is left.
    await new Promise((resolve) => server.close(resolve));
    while (work.size > 0) await Promise.all(work);
  }

  function stop() {
    stopping ??= (async () => {
      log(`[stop] stopping, messages in progress: ${work.size}`);
      let timer;
      const tooLate = new Promise((resolve) => {
        timer = setTimer(() => resolve('late'), maxMs);
        timer?.unref?.();
      });
      const outcome = await Promise.race([finishAll(), tooLate]);
      log(outcome === 'late' ? `[stop] gave up after ${maxMs}ms, messages in progress: ${work.size}` : '[stop] done');
      exit(0);
    })();
    return stopping;
  }

  return { track, stop, running: () => work.size };
}
