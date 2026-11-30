// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumePendingPushOpen,
  openOrchestrationFromPush,
  parsePushOpenTarget,
  PUSH_OPEN_PENDING,
  ORCHESTRATION_OPEN_EVENT,
  stripPushOpenParam,
} from './push-open.js';

const origin = 'https://app.example.test';

afterEach(() => { vi.unstubAllGlobals(); });

describe('push open target', () => {
  it('accepts only this origin and keeps the orchestration id', () => {
    expect(parsePushOpenTarget('/#/runs?orchestration=orch_123', origin)).toEqual({ orchestrationId: 'orch_123', url: '/#/runs?orchestration=orch_123' });
    expect(parsePushOpenTarget('/runs?orchestration=orch-123', origin)).toEqual({ orchestrationId: 'orch-123', url: '/runs?orchestration=orch-123' });
  });

  it('rejects other origins, protocol-relative escapes, missing ids and unsafe ids', () => {
    expect(parsePushOpenTarget('https://evil.example/#/runs?orchestration=orch_123', origin)).toBeNull();
    expect(parsePushOpenTarget('//evil.example/runs?orchestration=orch_123', origin)).toBeNull();
    expect(parsePushOpenTarget('/#/runs', origin)).toBeNull();
    expect(parsePushOpenTarget('/#/runs?orchestration=../../secret', origin)).toBeNull();
    expect(parsePushOpenTarget('javascript:alert(1)', origin)).toBeNull();
    expect(parsePushOpenTarget(42, origin)).toBeNull();
  });

  it('removes only the orchestration parameter and keeps other navigation state', () => {
    expect(stripPushOpenParam('/#/runs?orchestration=orch_123&tab=stats', origin)).toBe('/#/runs?tab=stats');
    expect(stripPushOpenParam('/runs?orchestration=orch_123&tab=stats', origin)).toBe('/runs?tab=stats');
    expect(stripPushOpenParam('/#/runs?tab=stats', origin)).toBe('/#/runs?tab=stats');
  });
});

describe('opening an orchestration from a push', () => {
  it('resolves the task, stores the round, and dispatches both the focus and open events', async () => {
    const calls: string[] = [];
    const stored: string[] = [];
    const opened = await openOrchestrationFromPush('/#/runs?orchestration=orch_123', {
      resolveTaskId: async (id) => { calls.push(`resolve:${id}`); return 'task_9'; },
      storePending: (value) => { calls.push('store'); stored.push(value); },
      clearLocation: () => calls.push('clear'),
      dispatch: (name, detail) => calls.push(`dispatch:${name}:${JSON.stringify(detail)}`),
    }, origin);
    expect(opened).toBe(true);
    expect(calls).toEqual([
      'resolve:orch_123',
      'store',
      'clear',
      `dispatch:${ORCHESTRATION_OPEN_EVENT}:${JSON.stringify({ taskId: 'task_9', orchestrationId: 'orch_123' })}`,
      `dispatch:dovun-open-task:${JSON.stringify({ taskId: 'task_9' })}`,
    ]);
    expect(JSON.parse(stored[0]!)).toEqual({ taskId: 'task_9', orchestrationId: 'orch_123' });
  });

  it('does not open or store anything when the round cannot be resolved', async () => {
    const dispatch = vi.fn();
    const storePending = vi.fn();
    const clearLocation = vi.fn();
    const opened = await openOrchestrationFromPush('/#/runs?orchestration=orch_404', {
      resolveTaskId: async () => { throw new Error('gone'); },
      storePending,
      clearLocation,
      dispatch,
    }, origin);
    expect(opened).toBe(false);
    expect(storePending).not.toHaveBeenCalled();
    expect(clearLocation).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('never follows a target outside this origin', async () => {
    const resolveTaskId = vi.fn(async () => 'task_9');
    const dispatch = vi.fn();
    expect(await openOrchestrationFromPush('https://evil.example/#/runs?orchestration=orch_123', { resolveTaskId, dispatch }, origin)).toBe(false);
    expect(resolveTaskId).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('pending hand-off', () => {
  it('takes a stored target once and then falls back to the current address', () => {
    const items = new Map<string, string>([[PUSH_OPEN_PENDING, '/#/runs?orchestration=orch_123']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
    vi.stubGlobal('window', { location: { origin, pathname: '/', search: '', hash: '#/today' } });
    expect(consumePendingPushOpen(origin)).toBe('/#/runs?orchestration=orch_123');
    expect(items.has(PUSH_OPEN_PENDING)).toBe(false);
    expect(consumePendingPushOpen(origin)).toBeNull();
  });

  it('reads a cold-start notification URL until it is cleaned', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('window', { location: { origin, pathname: '/', search: '', hash: '#/runs?orchestration=orch_123' } });
    expect(consumePendingPushOpen(origin)).toBe('/#/runs?orchestration=orch_123');
  });
});
