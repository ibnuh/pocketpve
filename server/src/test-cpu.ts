/** Processor time this thread has used since the call, in ms. For the tests that look for a runaway
 *  pattern or loop: a wall clock would also count what the rest of a busy machine does. */
export function cpuTimer(): () => number {
  const start = process.threadCpuUsage();
  return () => {
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000;
  };
}
