import { expect, it } from 'vitest';
import { listHarnessSessions } from './application/harness-sessions.js';
import { prisma } from './infrastructure/prisma.js';

it('paginates recent activity within the requested Harness and project, including ties at the page boundary', async () => {
  const nodeId = 'recent-list-fixture';
  const locationId = nodeId + '-project';
  const older = '2026-11-26T00:00:00.000Z';
  const newer = '2026-11-27T00:00:00.000Z';
  const row = (id: string) => ({
    nodeId, locationId, id, startCommandId: id, title: id, projectName: 'Fixture', createdAt: older, updatedAt: older,
  });
  // All 100 pins tie on activity, and their native order is the reverse of their IDs.
  const pins = Array.from({ length: 100 }, (_, i) => ({
    ...row(nodeId + '-' + String(i).padStart(2, '0')), pinnedAt: older, nativePinOrder: 99 - i,
  }));
  const latest = row(nodeId + '-latest');
  const claude = { ...row(nodeId + '-claude'), harness: 'claude', updatedAt: newer };
  const other = { ...row(nodeId + '-other'), locationId: nodeId + '-other-project', updatedAt: newer };
  const scope = { harness: 'codex', locationId };
  try {
    await prisma.harnessSession.createMany({ data: [
      ...pins, latest, claude, other, { ...row(nodeId + '-archived'), archivedAt: newer, updatedAt: newer },
    ] });
    await prisma.harnessSession.update({ where: { id: latest.id }, data: { updatedAt: newer } });
    const ordinary = await listHarnessSessions(scope);
    const pinIds = pins.map(pin => pin.id);
    expect(ordinary.sessions.map(s => s.id)).toEqual([...pinIds].reverse());
    const recent = await listHarnessSessions({ ...scope, order: 'recent' });
    expect(recent.sessions.map(s => s.id)).toEqual([latest.id, ...pinIds.slice(0, 99)]);
    expect(recent.nextCursor).toBe(pinIds[98]);
    const next = await listHarnessSessions({ ...scope, order: 'recent', cursor: recent.nextCursor });
    expect(next.sessions.map(s => s.id)).toEqual(pinIds.slice(99));
    expect(next.nextCursor).toBeNull();
    expect((await listHarnessSessions({ ...scope, harness: 'claude', order: 'recent' })).sessions.map(s => s.id)).toEqual([claude.id]);
    expect((await listHarnessSessions({ ...scope, locationId: other.locationId, order: 'recent' })).sessions.map(s => s.id)).toEqual([other.id]);
  } finally {
    await prisma.harnessSession.deleteMany({ where: { nodeId } });
  }
});
