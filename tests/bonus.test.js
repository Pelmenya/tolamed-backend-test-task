const http = require('http');

const BASE_URL = process.env.API_URL || 'http://localhost:3099';

/**
 * Helper: send HTTP request and return { status, body }
 */
function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const payload = body ? JSON.stringify(body) : null;

    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on('error', reject);

    if (payload) {
      req.write(payload);
    }

    req.end();
  });
}

/**
 * Helper: get current available balance for a user by fetching transactions
 */
async function getBalance(userId) {
  const txRes = await request('GET', `/users/${userId}/bonus-transactions`);
  const transactions = txRes.body;

  const accrualSum = transactions
    .filter((tx) => tx.type === 'accrual' && (tx.expires_at === null || new Date(tx.expires_at) > new Date()))
    .reduce((sum, tx) => sum + tx.amount, 0);

  const spendSum = transactions
    .filter((tx) => tx.type === 'spend')
    .reduce((sum, tx) => sum + tx.amount, 0);

  return accrualSum - spendSum;
}

const ALICE_ID = '11111111-1111-1111-1111-111111111111';
const BOB_ID = '22222222-2222-2222-2222-222222222222';

describe('Bonus System', () => {
  // ---------------------------------------------------------------
  // Scenario 1: Duplicate requestId does not create a second spend
  // ---------------------------------------------------------------
  describe('Idempotency', () => {
    it('duplicate request with the same requestId does not create a second spend', async () => {
      const balanceBefore = await getBalance(BOB_ID);

      // Skip if not enough balance
      if (balanceBefore < 1) {
        console.log('Skipping — Bob balance too low:', balanceBefore);
        return;
      }

      const requestId = `test-idem-${Date.now()}-${Math.random()}`;

      // First request — should succeed
      const res1 = await request('POST', `/users/${BOB_ID}/spend`, {
        amount: 1,
        requestId,
      });

      expect(res1.status).toBe(200);
      expect(res1.body.success).toBe(true);
      expect(res1.body.duplicated).toBe(false);

      // Second request with the same requestId — should return duplicated: true
      const res2 = await request('POST', `/users/${BOB_ID}/spend`, {
        amount: 1,
        requestId,
      });

      expect(res2.status).toBe(200);
      expect(res2.body.success).toBe(true);
      expect(res2.body.duplicated).toBe(true);

      // Balance should decrease only by 1, not by 2
      const balanceAfter = await getBalance(BOB_ID);
      expect(balanceAfter).toBe(balanceBefore - 1);
    });

    it('same requestId with different amount returns 409 conflict', async () => {
      const balanceBefore = await getBalance(BOB_ID);

      if (balanceBefore < 2) {
        console.log('Skipping — Bob balance too low:', balanceBefore);
        return;
      }

      const requestId = `test-conflict-${Date.now()}-${Math.random()}`;

      const res1 = await request('POST', `/users/${BOB_ID}/spend`, {
        amount: 1,
        requestId,
      });

      expect(res1.status).toBe(200);

      // Same requestId, different amount
      const res2 = await request('POST', `/users/${BOB_ID}/spend`, {
        amount: 2,
        requestId,
      });

      expect(res2.status).toBe(409);
    });

    it('Idempotency-Key header takes priority over body.requestId', async () => {
      const balanceBefore = await getBalance(BOB_ID);

      if (balanceBefore < 1) {
        console.log('Skipping — Bob balance too low:', balanceBefore);
        return;
      }

      const headerKey = `test-header-${Date.now()}-${Math.random()}`;
      const bodyKey = `test-body-${Date.now()}-${Math.random()}`;

      const res1 = await request(
        'POST',
        `/users/${BOB_ID}/spend`,
        { amount: 1, requestId: bodyKey },
        { 'Idempotency-Key': headerKey },
      );

      expect(res1.status).toBe(200);
      expect(res1.body.duplicated).toBe(false);

      // Repeat with same header key — should be duplicate
      const res2 = await request(
        'POST',
        `/users/${BOB_ID}/spend`,
        { amount: 1, requestId: bodyKey },
        { 'Idempotency-Key': headerKey },
      );

      expect(res2.status).toBe(200);
      expect(res2.body.duplicated).toBe(true);
    });
  });

  // ---------------------------------------------------------------
  // Scenario 2: Expired accrual is not counted in available balance
  // ---------------------------------------------------------------
  describe('Expired accruals', () => {
    it('expired accrual is not counted in available balance', async () => {
      // Alice has 300 (active) + 100 (expired) - 50 (spent) = 250 available
      // If expired was counted, she'd have 350 and 260 would succeed
      // Since it's not counted, 260 > 250 and it must fail
      const requestId = `test-expired-${Date.now()}-${Math.random()}`;

      const res = await request('POST', `/users/${ALICE_ID}/spend`, {
        amount: 260,
        requestId,
      });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Not enough bonus/i);
    });
  });

  // ---------------------------------------------------------------
  // Scenario 3: Concurrent spends do not lead to negative balance
  // ---------------------------------------------------------------
  describe('Concurrent spends', () => {
    it('concurrent spends do not allow negative balance', async () => {
      const currentBalance = await getBalance(BOB_ID);

      if (currentBalance < 10) {
        console.log('Skipping concurrency test — Bob balance too low:', currentBalance);
        return;
      }

      // Each request tries to spend the full balance — only one can succeed
      const spendAmount = currentBalance;
      const concurrentCount = 5;

      const promises = Array.from({ length: concurrentCount }, (_, i) =>
        request('POST', `/users/${BOB_ID}/spend`, {
          amount: spendAmount,
          requestId: `test-concurrent-${Date.now()}-${Math.random()}-${i}`,
        }),
      );

      const results = await Promise.all(promises);
      const successes = results.filter((r) => r.status === 200 && r.body.duplicated === false);
      const failures = results.filter((r) => r.status === 400);

      // Exactly one should succeed, the rest should fail with 400
      expect(successes.length).toBe(1);
      expect(failures.length).toBe(concurrentCount - 1);

      // Final balance must be 0, not negative
      const finalBalance = await getBalance(BOB_ID);
      expect(finalBalance).toBe(0);
    });
  });

  // ---------------------------------------------------------------
  // Scenario 4: Queue: re-processing does not create duplicate effects
  // ---------------------------------------------------------------
  describe('Expire accruals queue', () => {
    it('re-enqueue and re-processing does not create duplicate spends', async () => {
      // Trigger expire-accruals job
      const res1 = await request('POST', '/jobs/expire-accruals');
      expect(res1.status).toBe(200);
      expect(res1.body.queued).toBe(true);

      // Wait for the worker to process the job
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Get Alice's transactions — she has an expired accrual of 100
      const txRes1 = await request('GET', `/users/${ALICE_ID}/bonus-transactions`);
      const spendsBefore = txRes1.body.filter(
        (tx) => tx.type === 'spend' && tx.request_id && tx.request_id.startsWith('expire:'),
      );

      // The expire spends should exist (at least 1 for Alice's expired accrual)
      expect(spendsBefore.length).toBeGreaterThanOrEqual(1);

      // Trigger the job again — BullMQ may deduplicate by jobId,
      // but even if it runs again, spendBonus idempotency prevents duplicates
      const res2 = await request('POST', '/jobs/expire-accruals');

      // Wait again for processing
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Check Alice's transactions again
      const txRes2 = await request('GET', `/users/${ALICE_ID}/bonus-transactions`);
      const spendsAfter = txRes2.body.filter(
        (tx) => tx.type === 'spend' && tx.request_id && tx.request_id.startsWith('expire:'),
      );

      // Should be the same count — no duplicate expire spends
      expect(spendsAfter.length).toBe(spendsBefore.length);
    }, 15000);
  });
});
