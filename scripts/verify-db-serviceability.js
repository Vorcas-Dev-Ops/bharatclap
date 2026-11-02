const { Client } = require('pg');

async function main() {
  const connectionString = process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';
  const client = new Client({ connectionString });

  try {
    await client.connect();
    console.log('✓ Successfully connected to PostgreSQL:', connectionString.replace(/:[^:@]+@/, ':***@'));

    // Check PostGIS extension
    const extRes = await client.query("SELECT extname, extversion FROM pg_extension WHERE extname = 'postgis'");
    if (extRes.rows.length > 0) {
      console.log(`✓ PostGIS extension is active: version ${extRes.rows[0].extversion}`);
    } else {
      console.log('⚠ PostGIS extension is NOT active in this database');
    }

    // Check schema_migrations
    const migTable = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'schema_migrations'
      ) as exists
    `);

    if (migTable.rows[0]?.exists) {
      const migs = await client.query('SELECT version, filename, applied_at FROM schema_migrations ORDER BY version DESC LIMIT 5');
      console.log('Latest applied migrations in DB:');
      console.table(migs.rows);
    } else {
      console.log('ℹ schema_migrations table does not exist');
    }

    // Check catalog.service_areas table
    const tableRes = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'catalog' AND table_name = 'service_areas'
      ) as exists
    `);
    console.log(`catalog.service_areas table exists: ${tableRes.rows[0]?.exists}`);

    if (tableRes.rows[0]?.exists) {
      const cols = await client.query(`
        SELECT column_name, data_type, udt_name 
        FROM information_schema.columns 
        WHERE table_schema = 'catalog' AND table_name = 'service_areas'
      `);
      console.log('catalog.service_areas columns:');
      console.table(cols.rows);

      // Check constraints
      const cons = await client.query(`
        SELECT conname, pg_get_constraintdef(oid) 
        FROM pg_constraint 
        WHERE conrelid = 'catalog.service_areas'::regclass
      `);
      console.log('catalog.service_areas constraints:');
      console.table(cons.rows);
    }

  } catch (err) {
    console.error('Database connection error:', err.message);
  } finally {
    await client.end().catch(() => {});
  }
}

main();
