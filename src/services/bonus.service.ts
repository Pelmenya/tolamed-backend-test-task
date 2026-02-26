import { Op, QueryTypes } from 'sequelize';

import { sequelize } from '../db';
import { BonusTransaction } from '../models/BonusTransaction';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

/**
 * Calculate available bonus balance for a user.
 * Balance = SUM(active accruals) - SUM(spends)
 * Active accrual: expires_at IS NULL OR expires_at > NOW()
 */
export async function getUserBalance(
  userId: string,
  transaction?: ReturnType<typeof sequelize.transaction> extends Promise<infer T> ? T : never,
): Promise<number> {
  const [result] = await sequelize.query<{ balance: string }>(
    `
    SELECT
      COALESCE(
        (SELECT SUM(amount) FROM bonus_transactions
         WHERE user_id = :userId AND type = 'accrual'
           AND (expires_at IS NULL OR expires_at > NOW())),
        0
      )
      -
      COALESCE(
        (SELECT SUM(amount) FROM bonus_transactions
         WHERE user_id = :userId AND type = 'spend'),
        0
      )
      AS balance
    `,
    {
      replacements: { userId },
      type: QueryTypes.SELECT,
      transaction,
    },
  );

  return Number(result.balance);
}

export interface SpendResult {
  success: boolean;
  duplicated: boolean;
}

/**
 * Spend bonus points for a user with:
 * - DB transaction + advisory lock for concurrency protection
 * - Idempotency via (user_id, request_id) composite unique index
 * - Proper balance check (active accruals - spends)
 */
export async function spendBonus(
  userId: string,
  amount: number,
  requestId: string,
): Promise<SpendResult> {
  return sequelize.transaction(async (t) => {
    // Advisory lock on user_id to serialize concurrent spends for the same user
    // hashtext returns int4, which is safe for pg_advisory_xact_lock
    await sequelize.query(
      `SELECT pg_advisory_xact_lock(hashtext(:userId))`,
      { replacements: { userId }, transaction: t },
    );

    // Check for existing transaction with the same (user_id, request_id)
    const existing = await BonusTransaction.findOne({
      where: {
        user_id: userId,
        request_id: requestId,
      },
      transaction: t,
    });

    if (existing) {
      // Same requestId already processed — check if payload matches
      if (existing.amount === amount && existing.type === 'spend') {
        return { success: true, duplicated: true };
      }
      // Same requestId but different payload — conflict
      throw createAppError('Conflict: requestId already used with different payload', 409);
    }

    // Calculate balance within the lock
    const balance = await getUserBalance(userId, t);

    if (balance < amount) {
      throw createAppError('Not enough bonus', 400);
    }

    await BonusTransaction.create(
      {
        user_id: userId,
        type: 'spend',
        amount,
        expires_at: null,
        request_id: requestId,
      },
      { transaction: t },
    );

    return { success: true, duplicated: false };
  });
}

/**
 * Find all expired accruals for queue processing.
 */
export async function findExpiredAccruals(): Promise<BonusTransaction[]> {
  return BonusTransaction.findAll({
    where: {
      type: 'accrual',
      expires_at: {
        [Op.lt]: new Date(),
      },
    },
  });
}
