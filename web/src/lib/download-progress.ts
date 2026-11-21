/** Last percentage wget printed (`--progress=dot:giga` lines such as
 *  " 32768K ........ ........ 95% 55.1M 0s"). */
export function parseDownloadProgress(lines: readonly string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*\d+K[ .]+?\s(\d{1,3})%/.exec(lines[i] ?? "");
    if (m) return Math.min(100, Number(m[1]));
  }
  return undefined;
}
