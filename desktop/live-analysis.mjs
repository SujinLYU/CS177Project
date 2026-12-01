/** Serialize analysis requests and coalesce newer snapshots per meeting. */
export function createAnalysisQueue({ analyze, onStart = () => {}, onResult, onError = () => {}, onIdle = () => {} }) {
  const pending = new Map();
  let running = null;
  let draining = false;
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (pending.size) {
        const [id, job] = pending.entries().next().value;
        pending.delete(id);
        running = id;
        try {
          onStart(id);
          const result = await analyze(job);
          onResult(id, result, job);
        } catch (error) { onError(id, error); }
        finally { running = null; }
      }
    } finally { draining = false; onIdle(); }
  }
  return {
    enqueue(id, job) { pending.set(id, job); void drain(); },
    has(id) { return running === id || pending.has(id); },
    get busy() { return draining; },
  };
}
