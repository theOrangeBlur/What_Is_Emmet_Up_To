import type { Analysis, AutoClueResult, ClueTarget } from '../core/analyze';
import type { Draft } from '../core/draft';
import type { PuzzleCore, ThermoState } from '../core/types';
import type { WorkerRequest, WorkerResponse } from '../worker';

/**
 * Runs builder checks on a worker of its own, so they never wait on or cancel generation.
 * The latest request wins: a new one replaces a worker that is still busy.
 */
export class AnalyzeClient {
  private worker: Worker | null = null;
  private busy = false;
  private nextId = 1;
  private pending = new Map<number, (m: WorkerResponse) => void>();

  private get w(): Worker {
    if (!this.worker) {
      const w = new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<WorkerResponse>) => {
        const m = e.data;
        if ('id' in m) {
          this.busy = false;
          this.pending.get(m.id)?.(m);
          this.pending.delete(m.id);
        }
      };
      this.worker = w;
    }
    return this.worker;
  }

  private send(req: WorkerRequest): Promise<WorkerResponse> {
    if (this.busy) {
      this.worker?.terminate();
      this.worker = null;
      this.pending.clear();
    }
    this.busy = true;
    return new Promise((resolve) => {
      this.pending.set(req.id, resolve);
      this.w.postMessage(req);
    });
  }

  /** Resolves with the analysis, or never if a newer request replaced this one. */
  async analyze(core: PuzzleCore, painted: ThermoState[], removable: boolean): Promise<Analysis> {
    const m = await this.send({ type: 'analyze', id: this.nextId++, core, painted, removable });
    return (m as Extract<WorkerResponse, { type: 'analyzed' }>).result;
  }

  async autoClue(draft: Draft, target: ClueTarget, seed: string): Promise<AutoClueResult> {
    const m = await this.send({ type: 'autoclue', id: this.nextId++, draft, target, seed });
    return (m as Extract<WorkerResponse, { type: 'autoclued' }>).result;
  }

  async trim(core: PuzzleCore): Promise<number[]> {
    const m = await this.send({ type: 'trim', id: this.nextId++, core });
    return (m as Extract<WorkerResponse, { type: 'trimmed' }>).lines;
  }
}
