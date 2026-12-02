'use strict';

const DIVISION_QUEUE_LIMIT = 5;
const DAILY_PRIORITY_CREDIT_LIMIT = 3;
const GLOBAL_PRIORITY_LIMIT = 5;
const priorityDateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });

function getPriorityDay(now = new Date(Date.now())) {
  return priorityDateFormat.format(now);
}

function getPriorityStatus(queue) {
  const priorityCount = queue.filter((request) => request.isPriority).length;

  return {
    allowed: priorityCount < GLOBAL_PRIORITY_LIMIT,
    priorityCount,
    limit: GLOBAL_PRIORITY_LIMIT
  };
}

module.exports = {
  DIVISION_QUEUE_LIMIT,
  DAILY_PRIORITY_CREDIT_LIMIT,
  getPriorityDay,
  getPriorityStatus
};
