// Wall time includes descheduling. Track the event-loop thread's CPU separately.
export function timer() {
  const cpu = process.threadCpuUsage();
  const start = performance.now();
  return () => {
    const elapsed = performance.now() - start;
    const { user, system } = process.threadCpuUsage(cpu);
    return { wall_ms: +elapsed.toFixed(3), cpu_ms: (user + system) / 1000 };
  };
}

export function medianMs(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return +((sorted[mid] + sorted[sorted.length - 1 - mid]) / 2).toFixed(3);
}

// Keep setup and assertion costs out of the samples. Validate warmup responses too.
// Return the first observation separately for fixtures that measure a cold cache.
export async function measure(operation, check, { warmup = 3, samples = 11, prepare } = {}) {
  const wall = [],
    cpu = [];
  let first;
  for (let i = -warmup; i < samples; i++) {
    if (prepare) await prepare();
    const stop = timer();
    const result = await operation();
    const elapsed = stop();
    check(result);
    first ??= elapsed;
    if (i >= 0) {
      wall.push(elapsed.wall_ms);
      cpu.push(elapsed.cpu_ms);
    }
  }
  return { first, median: { wall_ms: medianMs(wall), cpu_ms: medianMs(cpu) } };
}
