/**
 * Regression tests for the DSH format v4 `Relationships.requireStep` guard in
 * appendSystemReplace: a `system/message` may only be appended while a
 * `step/start ... step/end` span is open in the host session log.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { appendSystemReplace } from '../lib/session/surface.js';

const ev = (seq, type, data) => ({ seq, type, data });
const openSpan = (turn, step) => [ev(0, 'turn/start', { turn }), ev(1, 'step/start', { turn, step })];
const mergedSystem = { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'merged' }] };

function makeLogSession(events) {
  const appended = [];
  return {
    appended,
    events,
    get seq() { return events.length; },
    eventAt(seq) { return events.find((e) => e.seq === seq); },
    snapshotEvents() { return events; },
    append(type, data, opts = {}) {
      const appendedEvent = { seq: events.length, type, data, ...opts };
      events.push(appendedEvent);
      appended.push(appendedEvent);
      return appendedEvent;
    }
  };
}

test('appendSystemReplace defers when the session log has no open step span', () => {
  const cases = [
    ['empty log', []],
    ['turn opened but no step', [ev(0, 'turn/start', { turn: 1 })]],
    ['step already ended', [...openSpan(1, 1), ev(2, 'step/end', { turn: 1, step: 1 })]],
    ['turn already ended', [...openSpan(1, 1), ev(2, 'step/end', { turn: 1, step: 1 }), ev(3, 'turn/end', { turn: 1 })]]
  ];
  for (const [label, events] of cases) {
    const session = makeLogSession(events);
    const res = appendSystemReplace(session, 0, mergedSystem, { turn: 1, step: 1 });
    assert.equal(res.ok, false, label + ': must defer');
    assert.match(String(res.reason), /no open turn\/step/, label + ': reason names the guard');
    assert.equal(session.appended.length, 0, label + ': must not append outside an open step');
  }
});

test('appendSystemReplace writes with turn/step resolved from the open log span, not stale opts', () => {
  const events = [...openSpan(3, 2), ev(2, 'step/end', { turn: 3, step: 2 }), ev(3, 'step/start', { turn: 3, step: 4 })];
  const session = makeLogSession(events);
  const res = appendSystemReplace(session, 5, mergedSystem, { turn: 99, step: 99 });
  assert.equal(res.ok, true);
  assert.equal(res.seq, 4);
  assert.equal(session.appended.length, 1);
  const appended = session.appended[0];
  assert.equal(appended.type, 'system/message');
  assert.equal(appended.data.turn, 3);
  assert.equal(appended.data.step, 4);
  assert.equal(appended.data.message.role, 'system');
  assert.ok(typeof appended.data.message.id === 'string' && appended.data.message.id.trim().length > 0);
  assert.deepEqual(appended.surfaceOp, { op: 'replace', startSeq: 5, endSeq: 5 });
  assert.deepEqual(appended.sourceEventSeqs, [5]);
});

test('appendSystemReplace guards through the eventAt/seq path without snapshotEvents', () => {
  const events = [...openSpan(2, 1)];
  const appended = [];
  const session = {
    get seq() { return events.length; },
    eventAt(seq) { return events[seq]; },
    append(type, data, opts = {}) {
      const appendedEvent = { seq: events.length, type, data, ...opts };
      events.push(appendedEvent);
      appended.push(appendedEvent);
      return appendedEvent;
    }
  };
  const res = appendSystemReplace(session, 0, mergedSystem, {});
  assert.equal(res.ok, true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].data.turn, 2);
  assert.equal(appended[0].data.step, 1);
  events.push(ev(events.length, 'step/end', { turn: 2, step: 1 }));
  events.push(ev(events.length, 'turn/end', { turn: 2 }));
  const deferred = appendSystemReplace(session, 0, mergedSystem, {});
  assert.equal(deferred.ok, false);
  assert.equal(appended.length, 1);
});

test('appendSystemReplace keeps legacy fallback for minimal mocks without an inspectable log', () => {
  const appended = [];
  const legacy = {
    turn: 4,
    step: 2,
    append(type, data, opts = {}) {
      const appendedEvent = { seq: appended.length, type, data, ...opts };
      appended.push(appendedEvent);
      return appendedEvent;
    }
  };
  assert.equal(appendSystemReplace(legacy, 0, mergedSystem, {}).ok, true);
  assert.equal(appended[0].data.turn, 4);
  assert.equal(appended[0].data.step, 2);
  assert.equal(appendSystemReplace(legacy, 0, mergedSystem, { turn: 7, step: 5 }).ok, true);
  assert.equal(appended[1].data.turn, 7);
  assert.equal(appended[1].data.step, 5);
  const bare = { append(type, data, opts = {}) { return { seq: 0, type, data, ...opts }; } };
  assert.equal(appendSystemReplace(bare, 0, mergedSystem, {}).ok, true);
});
