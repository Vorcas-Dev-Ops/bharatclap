const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

const URL = 'postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test';

(async () => {
  const c = new Client({ connectionString: URL });
  await c.connect();
  try {
    const f = await c.query("select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = 'set_updated_at'");
    console.log('set_updated_at:', JSON.stringify(f.rows));

    const sqlPath = path.resolve(__dirname, '..', 'migrations', '050_admin_assignment_history.sql');
    const sql = fs.readFileSync(sqlPath, 'utf-8');
    await c.query('BEGIN');
    await c.query(sql);
    await c.query(
      `INSERT INTO migration.schema_migrations (filename, checksum, execution_time_ms)
       VALUES ($1, 'manually-applied-for-race-test', 0)
       ON CONFLICT (filename) DO NOTHING`,
      ['050_admin_assignment_history.sql']
    );
    await c.query('COMMIT');
    console.log('050 applied OK');

    const t = await c.query("select to_regclass('booking.assignment_history') ah, to_regclass('booking.release_requests') rr");
    console.log('tables:', JSON.stringify(t.rows[0]));
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('ERROR:', err.message);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
