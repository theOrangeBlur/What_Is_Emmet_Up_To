/// <reference lib="webworker" />
import { analyze, autoClue, trimClues, type Analysis, type AutoClueResult, type ClueTarget } from './core/analyze';
import type { Draft } from './core/draft';
import { generate, type GenResult } from './core/generator';
import type { GenParams, PuzzleCore, ThermoState } from './core/types';

export type WorkerRequest =
  | { type: 'generate'; id: number; params: GenParams }
  | { type: 'batch'; id: number; params: GenParams; count: number }
  | { type: 'analyze'; id: number; core: PuzzleCore; painted: ThermoState[]; removable: boolean }
  | { type: 'trim'; id: number; core: PuzzleCore }
  | { type: 'autoclue'; id: number; draft: Draft; target: ClueTarget; seed: string };

export type WorkerResponse =
  | { type: 'generated'; id: number; result: GenResult }
  | { type: 'batchItem'; id: number; index: number; seed: string; result: GenResult }
  | { type: 'batchDone'; id: number }
  | { type: 'analyzed'; id: number; result: Analysis }
  | { type: 'trimmed'; id: number; lines: number[] }
  | { type: 'autoclued'; id: number; result: AutoClueResult };

const post = (m: WorkerResponse) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  if (m.type === 'generate') {
    post({ type: 'generated', id: m.id, result: generate(m.params) });
  } else if (m.type === 'batch') {
    for (let i = 0; i < m.count; i++) {
      const seed = `${m.params.seed}-${i + 1}`;
      post({ type: 'batchItem', id: m.id, index: i, seed, result: generate({ ...m.params, seed }) });
    }
    post({ type: 'batchDone', id: m.id });
  } else if (m.type === 'analyze') {
    post({ type: 'analyzed', id: m.id, result: analyze(m.core, m.painted, m.removable) });
  } else if (m.type === 'trim') {
    post({ type: 'trimmed', id: m.id, lines: trimClues(m.core) });
  } else if (m.type === 'autoclue') {
    post({ type: 'autoclued', id: m.id, result: autoClue(m.draft, m.target, m.seed) });
  }
};
