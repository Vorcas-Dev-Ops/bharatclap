const { Client } = require('pg');

async function main() {
  const client = new Client({ connectionString: 'postgresql://postgres:postgres@localhost:5433/bharatclap_migration_test' });
  await client.connect();

  console.log('=== Migration 041 Schema Inspection ===\n');

  // 1. Tables created/updated
  const tables = await client.query(`
    SELECT table_name 
    FROM information_schema.tables 
    WHERE table_schema = 'catalog' 
      AND table_name IN ('cities', 'service_areas', 'service_area_services', 'waitlist')
    ORDER BY table_name
  `);
  console.log('Tables:');
  console.table(tables.rows);

  // 2. Constraints on service_areas
  const constraints = await client.query(`
    SELECT conname, pg_get_constraintdef(c.oid) as definition
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'catalog' AND cl.relname = 'service_areas'
  `);
  console.log('\nConstraints on catalog.service_areas:');
  console.table(constraints.rows);

  // 3. Indexes on service_areas
  const indexes = await client.query(`
    SELECT indexname, indexdef 
    FROM pg_indexes 
    WHERE schemaname = 'catalog' AND tablename = 'service_areas'
  `);
  console.log('\nIndexes on catalog.service_areas:');
  console.table(indexes.rows);

  // 4. Cities seed status
  const cities = await client.query(`
    SELECT code, name, status, aliases FROM catalog.cities ORDER BY code
  `);
  console.log('\nCities configured:');
  console.table(cities.rows);

  await client.end();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
