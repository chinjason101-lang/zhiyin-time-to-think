import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sampler = fileURLToPath(new URL('./Sample-Guard.ps1', import.meta.url));
const GiB = 1024 ** 3;

export function createGuard({ config, data, powershell, finishBy = Infinity, journal }) {
  let pagingPressure = 0;
  let missed = 0;
  const sample = async (phase, pid = 0) => {
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', sampler,
      '-Phase', phase, '-TargetPid', String(pid)], { timeout: 12000, windowsHide: true });
    const row = JSON.parse(stdout);
    appendFileSync(join(data, 'resources.jsonl'), JSON.stringify(row) + '\n');
    return row;
  };
  let bootId;
  async function admit() {
    if (Date.now() + config.startupMs + config.shutdownMs >= finishBy) return false;
    try {
      const row = await sample('admission');
      bootId ??= row.bootTime;
      return !row.competitorProcesses?.length && row.bootTime === bootId && row.availableBytes >= config.requiredPhysicalGiB * GiB &&
        row.commitLimitBytes * config.stopCommitRatio - row.committedBytes >= config.requiredCommitGiB * GiB;
    } catch (error) {
      journal('sample-error', { error: error.message });
      return false;
    }
  }
  function watch(worker, state) {
    pagingPressure = 0;
    missed = 0;
    let sampling = false;
    const timer = setInterval(async () => {
      if (sampling || worker.exited) return;
      sampling = true;
      try {
        const row = await sample(state(), worker.pid);
        if (worker.exited) return;
        pagingPressure = row.availableBytes < 2 * GiB && row.pageReadsPerSec >= 100 ? pagingPressure + 1 : 0;
        missed = 0;
        const reason = row.availableBytes < GiB || row.committedBytes / row.commitLimitBytes >= config.stopCommitRatio ||
          pagingPressure >= 3 ? 'resource-pressure' :
          row.bootTime !== bootId || Date.now() + 30000 >= finishBy ? 'restart-or-scheduled-cutoff' : null;
        if (reason) {
          journal('owned-worker-emergency-stop', { reason, generation: worker.generation, pid: worker.pid });
          worker.terminate();
        }
      } catch (error) {
        if (worker.exited) return;
        journal('sample-error', { error: error.message });
        if (++missed >= 3) {
          journal('owned-worker-emergency-stop', { reason: 'sampling-unavailable', generation: worker.generation });
          worker.terminate();
        }
      } finally {
        sampling = false;
      }
    }, 2500);
    void worker.exit.then(() => clearInterval(timer));
  }
  return { admit, watch, sample };
}


