import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';

test('audit fingerprints deduplicate records even when actor and target IDs are null', () => {
  const store = new Store(':memory:');
  try {
    const entry = {
      actionType: 'UpdateRolesetData',
      actorId: null,
      targetId: null,
      oldRoleId: null,
      newRoleId: null,
      createdAt: '2026-12-16T20:00:00.000Z',
      description: 'Updated role description',
      raw: { created: '2026-12-16T20:00:00.000Z' },
    };
    const first = store.insertAction(555, entry);
    const second = store.insertAction(555, { ...entry, raw: { ...entry.raw } });
    assert.ok(first);
    assert.equal(second, null);
    assert.equal(store.listActions(555, { limit: 10 }).rows.length, 1);
  } finally {
    store.close();
  }
});

test('audit fingerprints distinguish different audit actions with otherwise nullable IDs', () => {
  const store = new Store(':memory:');
  try {
    const base = { actionType: 'UpdateRolesetData', actorId: null, targetId: null, createdAt: '2026-12-16T20:00:00.000Z' };
    assert.ok(store.insertAction(555, { ...base, description: 'First change' }));
    assert.ok(store.insertAction(555, { ...base, description: 'Second change' }));
    assert.equal(store.listActions(555, { limit: 10 }).rows.length, 2);
  } finally {
    store.close();
  }
});
