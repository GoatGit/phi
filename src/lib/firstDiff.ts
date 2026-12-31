// Window-local only. Bound the number of remembered workspace paths.
const timings = new Map<string, { start: number; seconds?: number }>();
export function taskCreated(root: string, id: string) {
  if (!root || !id) return;
  const key = JSON.stringify([root, id]);
  timings.delete(key);
  timings.set(key, { start: performance.now() });
  if (timings.size > 100) {
    const oldest = timings.keys().next().value;
    if (oldest !== undefined) timings.delete(oldest);
  }
}
export function firstDiffSeconds(root: string, id: string) {
  const timing = timings.get(JSON.stringify([root, id]));
  if (!timing) return;
  return (timing.seconds ??= Math.max(
    0,
    Math.round((performance.now() - timing.start) / 1000),
  ));
}
