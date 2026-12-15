import {plot} from './motion.mjs';

// Page timers are throttled when a tab is hidden. Keep the motion planner's
// short, sequential waits on a dedicated worker for the lifetime of this job.
export async function plotInBrowser(paths, device, controls, onProgress, bed, settings) {
  const clock = new Worker(new URL('./plot-clock.js', import.meta.url));
  let wake, fail, clockError;
  clock.onmessage = () => wake?.();
  clock.onerror = () => {
    clockError = new Error('Plot timing worker stopped. Re-home before plotting again.');
    fail?.(clockError);
  };
  function wait(ms) {
    return new Promise((resolve, reject) => {
      if (clockError) return reject(clockError);
      wake = resolve;
      fail = reject;
      clock.postMessage(ms);
    });
  }
  try {
    await plot(paths, device, controls, onProgress, wait, bed, settings);
  } finally {
    clock.terminate();
  }
}
