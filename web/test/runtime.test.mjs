import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manualAnswerPath, taskPhase, watchEvents } from '../src/runtime.ts';

test('manual response is scoped to the waiting job and parent', () => {
  const job = { id: 'ba31', state: 'running', manual: { parentId: 'beef', message: '确认' } };
  assert.equal(taskPhase(job), 'manual');
  assert.equal(manualAnswerPath(job), '/api/accounts/beef/container-jobs/ba31/answer');
  assert.equal(manualAnswerPath({ ...job, state: 'done' }), null);
  assert.equal(taskPhase({ ...job, state: 'review' }), 'review');
});

test('an event stream reports connection changes and stops dispatching after disposal', () => {
  const stream = new EventTarget();
  let closed = 0;
  stream.close = () => { closed++; };
  const observed = [];
  const dispose = watchEvents(stream, {
    connection: value => observed.push(value),
    change: value => observed.push(value)
  });
  for (const name of ['open', 'job', 'error', 'open', 'accounts', 'ping']) {
    stream.dispatchEvent(new Event(name));
  }
  dispose();
  stream.dispatchEvent(new Event('account'));
  assert.deepEqual(observed, ['connected', 'job', 'reconnecting', 'connected', 'accounts']);
  assert.equal(closed, 1);
});
