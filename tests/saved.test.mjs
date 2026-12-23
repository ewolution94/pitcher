import assert from 'node:assert/strict';
import test from 'node:test';
import { readPrefs, readRecent } from '../src/lib/saved.ts';

const BASE = { language: 'system', mode: 'keep', kick: false, loopBars: 8, autoMultiple: false, restoreSaved: false, zoom: 2 };
const prefs = (v) => readPrefs(typeof v === 'string' ? v : JSON.stringify(v), BASE, 7);
const entry = (id, more = {}) => ({ id, title: `Track ${id}`, channel: 'Someone', tempo: 131.25, shift: 1.5, mode: 'resample', mult: 2, at: 5, ...more });
const recent = (v) => readRecent(typeof v === 'string' ? v : JSON.stringify(v));

test('preferences come back as they were saved', () => {
  const mine = { language: 'de', mode: 'resample', kick: true, loopBars: 16, autoMultiple: true, restoreSaved: true, zoom: 0 };
  assert.deepEqual(prefs(mine), mine);
});

test('a preference of the wrong kind falls back alone', () => {
  assert.deepEqual(prefs({ language: null, mode: 'x', kick: 'yes', loopBars: 5, zoom: 2.5, restoreSaved: true, target: 90 }), { ...BASE, restoreSaved: true });
  for (const zoom of [-1, 7, '3', null]) assert.equal(prefs({ zoom }).zoom, 2);
  for (const all of ['', '{nope', 'null', '[]', '42', '"text"']) assert.deepEqual(prefs(all), BASE);
  assert.deepEqual(readPrefs(null, BASE, 7), BASE);
});

test('recent tracks come back as they were saved', () => {
  const list = [entry('a'), entry('b', { mode: 'keep', mult: 1, shift: 0 })];
  assert.deepEqual(recent(list), list);
});

test('one bad recent track does not take the others along', () => {
  const list = recent([null, 'text', 42, {}, entry('a'), entry('a', { title: 'again' }), { id: 'b', tempo: 'fast', shift: 40, mode: 7, mult: 3 }]);
  assert.deepEqual(list.map((r) => r.id), ['a', 'b']);
  assert.equal(list[0].title, 'Track a');
  assert.deepEqual(list[1], { id: 'b', title: 'b', channel: '', tempo: undefined, shift: 0, mode: 'keep', mult: 1, at: 0 });
  assert.equal(recent(Array.from({ length: 12 }, (_, i) => entry(`v${i}`))).length, 8);
});
