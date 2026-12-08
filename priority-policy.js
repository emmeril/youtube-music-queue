'use strict';

const DAILY_REQUEST_LIMIT = 5;
const DAILY_PRIORITY_CREDIT_LIMIT = 3;
const GLOBAL_PRIORITY_LIMIT = 5;
const jakartaDateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });

function getJakartaDay(now = new Date(Date.now())) {
  return jakartaDateFormat.format(now);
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
  DAILY_REQUEST_LIMIT,
  DAILY_PRIORITY_CREDIT_LIMIT,
  getJakartaDay,
  getPriorityStatus
};
