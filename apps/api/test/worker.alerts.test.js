const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rules = fs.readFileSync(path.resolve(__dirname, '../../../observability/prometheus-rules.yml'), 'utf8');

test('alerts distinguish API availability from worker availability', () => {
  assert.match(rules, /alert: ChatPayApiDown[\s\S]*up\{job="chatpay-api"\}/);
  assert.match(rules, /alert: ChatPayWorkerDown[\s\S]*up\{job="chatpay-worker"\}/);
  assert.match(rules, /alert: ChatPayWorkerNotReady[\s\S]*chatpay_worker_ready == 0/);
});

test('alerts cover wedged queues and stale deposit sweeps', () => {
  assert.match(rules, /alert: ChatPayQueueLagHigh[\s\S]*chatpay_queue_oldest_job_age_seconds/);
  assert.match(rules, /alert: ChatPayQueueStalled[\s\S]*chatpay_queue_stalled_jobs_total/);
  assert.match(rules, /alert: ChatPayDepositSweepStale[\s\S]*chatpay_deposit_sweep_age_seconds/);
});
