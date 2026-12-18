import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Lifecycle {
  constructor({ config, launch, journal, admit = async () => true,
    clock = { now: Date.now, set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { config, launch, journal, admit, clock });
    this.state = 'stopped';
    this.leases = new Map();
    this.queue = [];
  }

  reserve(owner) {
    if (this.closed) throw new ServiceError(503, 'Gateway is closing');
    if (this.leases.size >= this.config.maxLeases) throw new ServiceError(429, 'Lease limit reached');
    const id = randomUUID();
    this.journal('reserved', { lease: id, owner });
    const lease = { id, owner };
    this.leases.set(id, lease);
    this.clearIdle();
    this.setLeaseExpiry(lease);
    return lease;
  }

  setLeaseExpiry(lease) {
    this.clock.clear(lease.timer);
    lease.expires = this.clock.now() + this.config.maxLeaseMs;
    lease.timer = this.clock.set(() => this.release(lease.id, 'lease-expired'), this.config.maxLeaseMs);
    lease.timer?.unref?.();
  }

  renew(id) {
    if (this.closed) throw new ServiceError(503, 'Gateway is closing');
    const lease = this.lease(id);
    this.journal('lease-renewed', { lease: id });
    this.setLeaseExpiry(lease);
    return lease.expires;
  }

  lease(id) {
    const lease = this.leases.get(id);
    if (!lease || lease.released) throw new ServiceError(401, 'Live task lease required');
    return lease;
  }

  release(id, reason = 'released') {
    const lease = this.leases.get(id);
    if (!lease || lease.released) return;
    this.journal(reason, { lease: id });
    lease.released = true;
    this.clock.clear(lease.timer);
    this.leases.delete(id);
    for (const job of [...this.queue]) {
      if (job.lease === lease) this.cancelQueued(job, 'lease has ended');
    }
    this.considerIdle();
  }

  submit(lease, jobId, input, signal) {
    if (this.closed) throw new ServiceError(503, 'Gateway is closing');
    this.lease(lease.id);
    if (signal?.aborted) throw new ServiceError(499, 'Client departed before dispatch');
    if (this.queue.length >= this.config.maxQueue) throw new ServiceError(429, 'Queue full');
    return new Promise((resolve, reject) => {
      const job = { lease, jobId, input, resolve, reject };
      const abort = () => {
        if (this.active === job) this.journal('client-departed-active', { jobId });
        else this.cancelQueued(job, 'client departed');
      };
      job.detach = () => signal?.removeEventListener('abort', abort);
      this.journal('queued', { lease: lease.id, jobId });
      this.queue.push(job);
      this.clearIdle();
      signal?.addEventListener('abort', abort, { once: true });
      void this.pump();
    });
  }

  cancelQueued(job, reason) {
    const index = this.queue.indexOf(job);
    if (index < 0) return;
    this.journal('queue-cancelled', { jobId: job.jobId, reason });
    this.queue.splice(index, 1);
    job.detach();
    job.reject(new ServiceError(499, reason));
  }

  async ensure() {
    if (this.state === 'ready') return this.worker;
    if (this.state === 'draining') {
      await this.stopping;
      return this.ensure();
    }
    if (this.starting) return this.starting;
    this.state = 'starting';
    const generation = randomUUID();
    this.starting = Promise.resolve().then(async () => {
      const deadline = this.clock.now() + this.config.admissionMs;
      while (!(await this.admit())) {
        if (!this.queue.length || this.closed || this.clock.now() >= deadline) {
          throw new ServiceError(503, 'Resources unavailable for model start');
        }
        this.journal('resource-wait', { generation });
        await sleep(this.config.admissionRetryMs);
      }
      if (!this.queue.length || this.closed) throw new ServiceError(503, 'No task awaiting model');
      this.journal('worker-starting', { generation });
      const worker = this.launch(generation);
      this.worker = worker;
      try {
        await worker.ready;
        if (worker.generation !== generation || worker.exited) throw new Error('Worker identity mismatch or early exit');
      } catch (error) {
        await worker.stop();
        throw error;
      }
      this.state = 'ready';
      this.journal('worker-ready', { generation, pid: worker.pid });
      void worker.exit.then(details => {
        if (this.worker !== worker) return;
        this.clearIdle();
        this.journal('worker-exited', { generation, ...details });
        this.worker = null;
        this.state = 'stopped';
        void this.pump();
      });
      return worker;
    }).catch(error => {
      if (this.worker?.generation === generation) this.worker = null;
      this.state = 'stopped';
      this.journal('worker-start-failed', { generation, error: error.message });
      throw error;
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  async pump() {
    if (this.pumping || this.closed || !this.queue.length) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.closed) {
        let worker;
        try {
          worker = await this.ensure();
        } catch (error) {
          const waiters = this.queue.splice(0);
          for (const job of waiters) {
            this.journal('startup-rejected', { jobId: job.jobId });
            job.detach();
            job.reject(error);
          }
          continue;
        }
        const job = this.queue.shift();
        if (!job) break;
        this.active = job;
        this.journal('dispatched', { jobId: job.jobId, generation: worker.generation });
        try {
          const result = await worker.run(job.jobId, job.input);
          this.journal('backend-settled', { jobId: job.jobId, ok: true });
          job.resolve(result);
        } catch (error) {
          this.journal('backend-settled', { jobId: job.jobId, ok: false, error: error.message });
          job.reject(error);
        } finally {
          this.active = null;
          job.detach();
        }
      }
    } finally {
      this.pumping = false;
      this.considerIdle();
    }
  }

  clearIdle() {
    this.clock.clear(this.idleTimer);
    this.idleTimer = null;
    this.idleToken = null;
  }

  isIdle() {
    return this.state === 'ready' && !this.active && !this.queue.length && !this.leases.size;
  }

  considerIdle() {
    if (this.closed || !this.isIdle() || this.idleToken) return;
    const token = Symbol();
    const generation = this.worker.generation;
    this.idleToken = token;
    this.journal('idle-armed', { generation, delayMs: this.config.idleMs });
    this.idleTimer = this.clock.set(() => {
      if (this.idleToken !== token || !this.isIdle() || this.worker.generation !== generation) return;
      this.clearIdle();
      void this.drain('idle').catch(error => this.journal('drain-error', { error: error.message }));
    }, this.config.idleMs);
    this.idleTimer?.unref?.();
  }

  drain(reason) {
    if (this.stopping) return this.stopping;
    if (this.active) throw new Error('Cannot drain while backend is computing');
    if (!this.worker) return Promise.resolve();
    const worker = this.worker;
    this.state = 'draining';
    this.journal('worker-draining', { generation: worker.generation, reason });
    this.stopping = Promise.resolve().then(() => worker.stop()).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }
}

