const dns = require('node:dns');
dns.setServers(['8.8.8.8', '8.8.4.4']);
const { MongoClient } = require('mongodb');
const { Pool } = require('pg');
const crypto = require('crypto');

const MONGO_URI = 'mongodb+srv://fixvoadmin_db_user:Fixvo123@cluster0.rdlnwbx.mongodb.net/?appName=Cluster0';
const PG_URI = 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

function slugify(text) {
  if (!text) return 'item-' + Math.random().toString(36).substring(2, 7);
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[\s\W-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function sync() {
  console.log('🚀 Starting Catalog Sync from MongoDB Atlas to PostgreSQL...');
  const mongo = new MongoClient(MONGO_URI);
  const pg = new Pool({ connectionString: PG_URI });

  try {
    await mongo.connect();
    console.log('✅ Connected to MongoDB Atlas');
    const mongoDb = mongo.db('catalog_db');

    // 1. SYNC CATEGORIES
    console.log('\n--- Syncing Categories ---');
    const mongoCategories = await mongoDb.collection('categories').find({ isDeleted: { $ne: true } }).toArray();
    console.log(`Found ${mongoCategories.length} categories in Atlas.`);

    const categoryIdMap = new Map(); // mongo_id -> pg_uuid

    for (const cat of mongoCategories) {
      const mongoId = cat._id.toString();
      const name = cat.category_name || cat.name || 'Unnamed Category';
      const slug = cat.slug || slugify(name);
      const icon = cat.icon || null;
      const image = cat.image || null;
      const desc = cat.description || name;
      const status = (cat.status || 'active').toLowerCase() === 'inactive' ? 'inactive' : 'active';
      const requiresGender = Boolean(cat.requiresGenderSelection || cat.requires_gender_selection);

      // Check if already in PG by legacy_mongo_id or name
      const existing = await pg.query(
        'SELECT id FROM catalog.categories WHERE legacy_mongo_id = $1 OR name = $2',
        [mongoId, name]
      );

      let pgId;
      if (existing.rows.length > 0) {
        pgId = existing.rows[0].id;
        // Update
        await pg.query(
          `UPDATE catalog.categories 
           SET name = $1, slug = $2, icon = $3, image = $4, description = $5, 
               status = $6, requires_gender_selection = $7, legacy_mongo_id = $8, updated_at = NOW()
           WHERE id = $9`,
          [name, slug, icon, image, desc, status, requiresGender, mongoId, pgId]
        );
        console.log(`  Updated category: "${name}" (${pgId})`);
      } else {
        // Insert
        pgId = crypto.randomUUID();
        await pg.query(
          `INSERT INTO catalog.categories (id, name, slug, icon, image, description, status, requires_gender_selection, legacy_mongo_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())`,
          [pgId, name, slug, icon, image, desc, status, requiresGender, mongoId]
        );
        console.log(`  Inserted category: "${name}" (${pgId})`);
      }
      categoryIdMap.set(mongoId, pgId);
    }

    // 2. SYNC SERVICES
    console.log('\n--- Syncing Services ---');
    const mongoServices = await mongoDb.collection('services').find({ isDeleted: { $ne: true } }).toArray();
    console.log(`Found ${mongoServices.length} services in Atlas.`);

    const serviceIdMap = new Map(); // mongo_id -> pg_uuid

    for (const s of mongoServices) {
      const mongoId = s._id.toString();
      const mongoCatId = s.category_id ? s.category_id.toString() : null;
      const pgCatId = categoryIdMap.get(mongoCatId);

      if (!pgCatId) {
        console.warn(`  ⚠️ Skipping service "${s.service_name}": Category not found (${mongoCatId})`);
        continue;
      }

      const name = s.service_name || s.name || 'Unnamed Service';
      let slug = s.slug || slugify(name);
      const desc = s.description || name;
      const basePrice = Number(s.base_price || s.price || 0);
      const duration = Number(s.duration || 60);
      const images = Array.isArray(s.images) && s.images.length > 0 ? s.images : (s.image ? [s.image] : []);
      const status = (s.status || 'active').toLowerCase() === 'inactive' ? 'inactive' : 'active';
      const gender = (s.gender_applicability || 'men').toLowerCase() === 'women' ? 'women' : 'men';

      // Check existing
      const existing = await pg.query(
        'SELECT id FROM catalog.services WHERE legacy_mongo_id = $1 OR slug = $2',
        [mongoId, slug]
      );

      let pgId;
      if (existing.rows.length > 0) {
        pgId = existing.rows[0].id;
        await pg.query(
          `UPDATE catalog.services
           SET category_id = $1, service_name = $2, description = $3, base_price = $4,
               duration = $5, images = $6, status = $7, gender_applicability = $8, legacy_mongo_id = $9, updated_at = NOW()
           WHERE id = $10`,
          [pgCatId, name, desc, basePrice, duration, images, status, gender, mongoId, pgId]
        );
      } else {
        pgId = crypto.randomUUID();
        // ensure unique slug
        let finalSlug = slug;
        let suffix = 1;
        while (true) {
          const checkSlug = await pg.query('SELECT id FROM catalog.services WHERE slug = $1', [finalSlug]);
          if (checkSlug.rows.length === 0) break;
          finalSlug = `${slug}-${suffix++}`;
        }
        await pg.query(
          `INSERT INTO catalog.services (id, category_id, service_name, slug, description, base_price, duration, images, status, gender_applicability, legacy_mongo_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())`,
          [pgId, pgCatId, name, finalSlug, desc, basePrice, duration, images, status, gender, mongoId]
        );
      }
      serviceIdMap.set(mongoId, pgId);
    }
    console.log(`✅ Synced ${serviceIdMap.size} services.`);

    // 3. SYNC SUBSERVICES
    console.log('\n--- Syncing Subservices ---');
    const mongoSubservices = await mongoDb.collection('subservices').find({ isDeleted: { $ne: true } }).toArray();
    console.log(`Found ${mongoSubservices.length} subservices in Atlas.`);

    let subCount = 0;
    for (const sub of mongoSubservices) {
      const mongoId = sub._id.toString();
      const mongoSvcId = sub.service_id ? sub.service_id.toString() : null;
      const pgSvcId = serviceIdMap.get(mongoSvcId);

      if (!pgSvcId) continue;

      const name = sub.subservice_name || sub.name || 'Unnamed Subservice';
      const desc = sub.description || name;
      const basePrice = sub.base_price !== undefined ? Number(sub.base_price) : 0;
      const duration = sub.duration !== undefined ? Number(sub.duration) : 30;
      const image = sub.image || null;
      const status = (sub.status || 'active').toLowerCase() === 'inactive' ? 'inactive' : 'active';

      let taxRegime = 'STANDARD_TCS';
      const lowerName = name.toLowerCase();
      if (lowerName.includes('plumb') || lowerName.includes('carpent') || lowerName.includes('clean')) {
        taxRegime = 'SECTION_9_5_ECO';
      }

      const existing = await pg.query(
        'SELECT id FROM catalog.subservices WHERE legacy_mongo_id = $1',
        [mongoId]
      );

      if (existing.rows.length > 0) {
        await pg.query(
          `UPDATE catalog.subservices
           SET service_id = $1, subservice_name = $2, description = $3, base_price = $4,
               duration = $5, image = $6, status = $7, tax_regime = $8, updated_at = NOW()
           WHERE id = $9`,
          [pgSvcId, name, desc, basePrice, duration, image, status, taxRegime, existing.rows[0].id]
        );
      } else {
        const pgId = crypto.randomUUID();
        await pg.query(
          `INSERT INTO catalog.subservices (id, service_id, subservice_name, description, base_price, duration, image, status, tax_regime, legacy_mongo_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())`,
          [pgId, pgSvcId, name, desc, basePrice, duration, image, status, taxRegime, mongoId]
        );
      }
      subCount++;
    }
    console.log(`✅ Synced ${subCount} subservices.`);

    // 4. CLEAR REDIS CACHE
    try {
      const redis = require('redis');
      const redisClient = redis.createClient({ url: 'redis://localhost:6379' });
      await redisClient.connect();
      const keys = await redisClient.keys('catalog:*');
      if (keys.length > 0) {
        await redisClient.del(keys);
        console.log(`🧹 Flushed ${keys.length} catalog cache keys from Redis.`);
      }
      await redisClient.quit();
    } catch (re) {
      console.warn('Redis flush error:', re.message);
    }

    console.log('\n🎉 ALL CATALOG DATA SYNCED SUCCESSFULLY!');
  } catch (err) {
    console.error('❌ Sync failed:', err);
  } finally {
    await mongo.close();
    await pg.end();
  }
}

sync();
