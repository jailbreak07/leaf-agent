import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createRunnerAffinity } from '../src/runner-affinity.ts';

it('stages takeover per actor, forgets absent candidates and never renews a continuous wait', () => {
  const pool = [1, 2, 3].map(slot => createRunnerAffinity(slot, 3, 50)!);
  const eligible = (now: number, actors: string[]) => {
    const filters = pool.map(scan => scan(now));
    return actors.map(id => [1, 2, 3].filter(slot => !filters[slot - 1]!(id)));
  };
  const both = ['agent1', 'agent3'];
  assert.deepEqual(eligible(0, both), [[2], [3]]);
  assert.deepEqual(eligible(299, both), [[2], [3]]);
  assert.deepEqual(eligible(300, both), [[2, 3], [1, 3]]);
  assert.deepEqual(eligible(599, ['agent1']), [[2, 3]]);
  assert.deepEqual(eligible(600, both), [[1, 2, 3], [3]]);
  assert.deepEqual(eligible(5000, both), [[1, 2, 3], [1, 2, 3]]);
});

it('leaves single, custom and unconfigured runners unrestricted', () => {
  for (const [slot, size] of [[1, 1], [NaN, 3], [4, 3], [1, NaN], [1, 2.5]] as const) {
    assert.equal(createRunnerAffinity(slot, size, 50), undefined);
  }
});
