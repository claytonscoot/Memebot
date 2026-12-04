// Event-loop delay, event-loop busy share and garbage-collection time for the current thread (MB-50 measurement).
// Cheap: one histogram and one GC observer per thread. read() returns the last period and starts a new one.
import {monitorEventLoopDelay, PerformanceObserver, performance} from 'node:perf_hooks';
export function perfMeter() {
  const h = monitorEventLoopDelay({resolution: 20}); h.enable();
  let gcN = 0, gcMs = 0, gcMax = 0, elu = performance.eventLoopUtilization();
  const ob = new PerformanceObserver(list => { for (const e of list.getEntries()) { gcN++; gcMs += e.duration; gcMax = Math.max(gcMax, e.duration); } });
  try { ob.observe({entryTypes: ['gc']}); } catch (e) {}
  return {
    read() {
      const ms = v => +Math.max(0, v / 1e6 - 20).toFixed(1), // the histogram includes the 20 ms sampling interval itself
         e2 = performance.eventLoopUtilization(elu); elu = performance.eventLoopUtilization();
      const out = {at: Date.now(), loopP50Ms: ms(h.percentile(50)), loopP99Ms: ms(h.percentile(99)), loopMaxMs: ms(h.max), busy: +e2.utilization.toFixed(3), gcCount: gcN, gcMs: +gcMs.toFixed(1), gcMaxMs: +gcMax.toFixed(1)};
      h.reset(); gcN = 0; gcMs = 0; gcMax = 0; return out;
    },
  };
}
