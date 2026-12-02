'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getPriorityStatus, getPriorityDay } = require('../priority-policy');

function queueWithPriorityCount(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `priority-${index + 1}`,
    isPriority: true
  }));
}

test('five priority songs fill the global slots available to other accounts', () => {
  const available = getPriorityStatus(queueWithPriorityCount(4));
  const full = getPriorityStatus([...queueWithPriorityCount(5), { isPriority: false }]);

  assert.deepEqual(available, { allowed: true, priorityCount: 4, limit: 5 });
  assert.deepEqual(full, { allowed: false, priorityCount: 5, limit: 5 });
});

test('the priority credit date changes at midnight in Jakarta', () => {
  assert.equal(getPriorityDay(new Date('2026-12-01T16:59:59Z')), '2026-12-01');
  assert.equal(getPriorityDay(new Date('2026-12-01T17:00:00Z')), '2026-12-02');
});
