import { Queue, Worker } from 'bullmq';

import { redis } from './redis';
import { findExpiredAccruals, spendBonus } from './services/bonus.service';

const queueConnection = redis.duplicate();

export const bonusQueue = new Queue('bonusQueue', {
  connection: queueConnection,
});

let expireAccrualsWorker: Worker | null = null;

export function startExpireAccrualsWorker(): Worker {
  if (expireAccrualsWorker) {
    return expireAccrualsWorker;
  }

  expireAccrualsWorker = new Worker(
    'bonusQueue',
    async (job) => {
      if (job.name === 'expireAccruals') {
        console.log(`[worker] expireAccruals started, jobId=${job.id}`);

        const expiredAccruals = await findExpiredAccruals();

        console.log(`[worker] found ${expiredAccruals.length} expired accruals`);

        for (const accrual of expiredAccruals) {
          const requestId = `expire:${accrual.id}`;

          try {
            await spendBonus(accrual.user_id, accrual.amount, requestId);
            console.log(`[worker] expired accrual ${accrual.id}, amount=${accrual.amount}`);
          } catch (err: unknown) {
            const error = err as Error & { status?: number };
            // 400 (not enough bonus) or 409 (conflict) — skip, don't retry
            if (error.status === 400 || error.status === 409) {
              console.log(`[worker] skipped accrual ${accrual.id}: ${error.message}`);
              continue;
            }
            throw err;
          }
        }

        console.log(`[worker] expireAccruals done`);
      }
    },
    {
      connection: redis.duplicate(),
    },
  );

  expireAccrualsWorker.on('failed', (job, err) => {
    console.error(`[worker] failed, jobId=${job?.id}`, err);
  });

  return expireAccrualsWorker;
}
