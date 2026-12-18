import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function launchChild({ executable, args, cwd, env, generation, config, journal }) {
  const child = spawn(executable, [...args, generation], {
    cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = createInterface({ input: child.stdout });
  child.stderr.on('data', chunk => journal('worker-stderr', { generation, text: chunk.toString().slice(0, 4000) }));
  child.stdin.on('error', error => journal('worker-pipe-error', { generation, error: error.message }));
  let pending, exitDetails, stopping;
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const timer = setTimeout(() => ready.reject(new Error('Worker ready deadline exceeded')), config.startupMs);
  function failProtocol(reason) {
    ready.reject(new Error(reason));
    journal('worker-protocol-fault', { generation, reason });
    terminate();
  }
  function terminate() {
    if (!exitDetails) child.kill();
  }
  out.on('line', line => {
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      failProtocol('Unframed worker reply');
      return;
    }
    if (reply.generation !== generation || reply.pid !== child.pid) {
      failProtocol('Worker reply belongs to a different process or generation');
      return;
    }
    if (reply.type === 'ready' && !worker.verified) {
      if (config.expectedRevision && reply.modelRevision !== config.expectedRevision) {
        failProtocol('Worker checkpoint fingerprint mismatch');
        return;
      }
      worker.verified = true;
      clearTimeout(timer);
      journal('worker-handshake', { generation, pid: child.pid, modelRevision: reply.modelRevision });
      ready.resolve();
      return;
    }
    if (reply.type !== 'result' || !pending || reply.jobId !== pending.jobId) {
      failProtocol('Unexpected worker job result');
      return;
    }
    const operation = pending;
    pending = null;
    clearTimeout(operation.timer);
    if (reply.error) operation.reject(new Error(reply.error));
    else operation.resolve(reply.result);
  });
  child.once('error', error => ready.reject(error));
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    exitDetails = { code, signal, pid: child.pid };
    ready.reject(new Error('Worker exited before ready'));
    clearTimeout(pending?.timer);
    pending?.reject(new Error('Worker exited before backend settlement'));
    pending = null;
    done.resolve(exitDetails);
  });
  const worker = {
    generation, ready: ready.promise, exit: done.promise, terminate,
    get pid() { return child.pid; },
    get exited() { return !!exitDetails; },
    run(jobId, input) {
      if (exitDetails || pending || stopping || !worker.verified) throw new Error('Worker unavailable');
      const operation = Promise.withResolvers();
      const timer = setTimeout(() => {
        journal('owned-worker-job-deadline', { generation, jobId, pid: child.pid });
        terminate();
      }, config.workerJobMs);
      pending = { ...operation, jobId, timer };
      child.stdin.write(JSON.stringify({ generation, type: 'run', jobId, input }) + '\n', error => {
        if (error) terminate();
      });
      return operation.promise;
    },
    stop() {
      if (!stopping) {
        child.stdin.end();
        const escalation = setTimeout(terminate, config.shutdownMs);
        stopping = done.promise.finally(() => clearTimeout(escalation));
      }
      return stopping;
    },
  };
  return worker;
}

