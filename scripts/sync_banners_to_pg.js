const dns = require('node:dns');
dns.setServers(['8.8.8.8', '8.8.4.4']);
const { MongoClient } = require('mongodb');
const { Pool } = require('pg');

const MONGO_URI = 'mongodb+srv://fixvoadmin_db_user:Fixvo123@cluster0.rdlnwbx.mongodb.net/?appName=Cluster0';
const PG_URI = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

async function syncBanners() {
  console.log('🚀 Starting Banners Sync from MongoDB Atlas to PostgreSQL...');
  const mongo = new MongoClient(MONGO_URI);
  const pg = new Pool({ connectionString: PG_URI });

  try {
    await mongo.connect();
    console.log('✅ Connected to MongoDB Atlas');
    const catalogDb = mongo.db('catalog_db');

    const mongoBanners = await catalogDb.collection('banners').find({}).toArray();
    console.log(`Found ${mongoBanners.length} banners in MongoDB Atlas catalog_db.`);

    // 1. Insert/Upsert existing banners from MongoDB Atlas
    for (const b of mongoBanners) {
      const mongoId = b._id.toString();
      const title = b.title || 'Special Offer';
      const subtitle = b.subtitle || null;
      const image = b.image_url || b.image || null;
      const link = b.redirect_url || b.link || '/';
      const buttonText = b.button_text || 'Explore';
      const position = Number(b.display_order ?? b.position ?? 1);
      const status = (b.status || 'active').toLowerCase() === 'inactive' ? 'inactive' : 'active';
      const role = (b.role || 'user').toLowerCase();
      const audience = role === 'provider' ? 'provider' : (role === 'user' ? 'user' : 'both');
      const placement = audience === 'provider' ? 'provider_dashboard' : 'homepage_top';
      const redirectType = b.redirect_type || 'url';
      const createdAt = b.createdAt ? new Date(b.createdAt) : new Date();
      const updatedAt = b.updatedAt ? new Date(b.updatedAt) : new Date();

      const existing = await pg.query('SELECT id FROM catalog.banners WHERE legacy_mongo_id = $1', [mongoId]);
      if (existing.rows.length > 0) {
        await pg.query(
          `UPDATE catalog.banners SET
            title = $1, subtitle = $2, image = $3, link = $4, button_text = $5,
            position = $6, status = $7, audience = $8, placement = $9,
            redirect_type = $10, updated_at = NOW()
          WHERE id = $11`,
          [title, subtitle, image, link, buttonText, position, status, audience, placement, redirectType, existing.rows[0].id]
        );
      } else {
        await pg.query(
          `INSERT INTO catalog.banners (
            title, subtitle, image, link, button_text, position, status,
            audience, placement, redirect_type, background_color, text_color,
            template_config, legacy_mongo_id, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, '#5E2FD9', '#FFFFFF',
            '{"template":"split"}'::jsonb, $11, $12, $13
          )`,
          [
            title, subtitle, image, link, buttonText, position, status,
            audience, placement, redirectType, mongoId, createdAt, updatedAt
          ]
        );
      }
      console.log(`  -> Synced banner [${audience} / ${placement}]: "${title}"`);
    }

    // 2. Also ensure the primary Customer App Hero Banner is seeded if not present
    const primaryCheck = await pg.query("SELECT id FROM catalog.banners WHERE legacy_mongo_id = 'primary_salon_hero'");
    if (primaryCheck.rows.length === 0) {
      await pg.query(
        `INSERT INTO catalog.banners (
          title, subtitle, image, link, button_text, position, status,
          audience, placement, redirect_type, background_color, text_color,
          template_config, legacy_mongo_id, created_at, updated_at
        ) VALUES (
          'Salon at Home',
          'Get additional 25% off on your first booking with expert beauty professionals.',
          '/images/banner/book.jpeg',
          '/category/women-salon',
          'Book Now',
          0,
          'active',
          'user',
          'homepage_top',
          'category',
          '#5E2FD9',
          '#FFFFFF',
          '{"template":"split"}'::jsonb,
          'primary_salon_hero',
          NOW(),
          NOW()
        )`
      );
      console.log('  -> Seeded primary Hero Banner: "Salon at Home"');
    }

    const totalCountRes = await pg.query('SELECT count(*) FROM catalog.banners');
    console.log(`\n🎉 Banners sync complete! Total banners now in PostgreSQL: ${totalCountRes.rows[0].count}`);

    await mongo.close();
    await pg.end();
  } catch (err) {
    console.error('Error syncing banners:', err);
    await mongo.close();
    await pg.end();
    process.exit(1);
  }
}

syncBanners();
