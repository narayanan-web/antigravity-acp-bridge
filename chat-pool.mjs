import { runAgent } from './acp.mjs';

export function createChatPool(size, shutdown) {
  const waiting = [];
  const stopped = new AbortController();
  const poolSignal = AbortSignal.any([stopped.signal, shutdown]);

  function fill() {
    if (poolSignal.aborted) return;
    while (waiting.length < size) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, poolSignal]);
      const handoff = Promise.withResolvers();
      const entry = { controller, handoff, ready: false };
      waiting.push(entry);
      const timer = setTimeout(() => controller.abort(new Error('ACP warm-up timed out.')), 15_000);
      timer.unref();
      entry.result = runAgent({
        signal,
        async waitForChat(operation) {
          clearTimeout(timer);
          operation.throwIfAborted();
          entry.ready = true;
          const abort = () => handoff.reject(operation.reason);
          operation.addEventListener('abort', abort, { once: true });
          try {
            return await handoff.promise;
          } finally {
            operation.removeEventListener('abort', abort);
          }
        },
      }).finally(() => {
        clearTimeout(timer);
        const index = waiting.indexOf(entry);
        if (index !== -1) waiting.splice(index, 1);
      });
      // A spare may fail before any HTTP request has claimed it.
      entry.result.catch(() => {});
    }
  }

  return {
    fill,
    readyCount() {
      return waiting.filter((entry) => entry.ready).length;
    },
    stop() {
      stopped.abort();
    },
    async run(task, onClaim) {
      task.signal.throwIfAborted();
      const ready = waiting.findIndex((entry) => entry.ready);
      const [entry] = waiting.splice(Math.max(ready, 0), 1);
      fill();
      onClaim(Boolean(entry?.ready));
      if (!entry) return runAgent(task);
      const abort = () => entry.controller.abort(task.signal.reason);
      task.signal.addEventListener('abort', abort, { once: true });
      try {
        entry.handoff.resolve(task);
        return await entry.result;
      } finally {
        task.signal.removeEventListener('abort', abort);
      }
    },
  };
}
