'use strict';

module.exports = {
  async up(queryInterface) {
    // Drop the old global unique index on request_id
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS bonus_transactions_request_id_uq;
    `);

    // Create composite unique index (user_id, request_id) — partial, only where request_id IS NOT NULL
    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX bonus_transactions_user_id_request_id_uq
        ON bonus_transactions (user_id, request_id)
        WHERE request_id IS NOT NULL;
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS bonus_transactions_user_id_request_id_uq;
    `);

    // Restore original global unique index
    await queryInterface.addIndex('bonus_transactions', ['request_id'], {
      name: 'bonus_transactions_request_id_uq',
      unique: true,
    });
  },
};
