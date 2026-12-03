                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    5/**
 * Verifies the 078 service-detail content flow end to end through the gateway:
 * an admin token can write how-it-works steps, aftercare tips and FAQs for a
 * service, the public read sees the new rows straight away (the write must bust
 * the catalog cache), a partial save cannot clear the sections it did not send,
 * and bad input is refused instead of reaching the database.
 *
 *   node scripts/verify_service_content_flow.js
 *
 * The prose it writes is starter editorial copy for the services surfaced on the
 * home page. It is admin content, editable in Admin -> Services -> Content, and
 * the script replaces whatever was there before, so it is safe to re-run.
 */
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const jwt = require(path.resolve(__dirname, '../auth-service/node_modules/jsonwebtoken'));
const { Pool } = require(path.resolve(__dirname, '../provider-service/node_modules/pg'));
require(path.resolve(__dirname, '../auth-service/node_modules/dotenv')).config({
  path: path.resolve(__dirname, '../.env'),
});

const API = process.env.VERIFY_API_URL || 'http://127.0.0.1:5000/api';
const pool = new Pool({
  connectionString:
    process.env.PG_URI ||
    process.env.DATABASE_URL ||
    'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test',
});

/** The category rows the home page features (frontend ServiceSections FEATURED_SLUGS). */
const FEATURED_SLUGS = ['men-salon-massage', 'women-salon-massage', 'electrician'];

/**
 * One entry per service the home rows feature. Service names are not unique
 * across categories ("Haircut & Styling" also sits under "beauty"), so the
 * lookup below narrows to the featured slugs first and then insists on exactly
 * one row per entry, rather than writing into whichever match comes first.
 */
const CONTENT_BY_SERVICE = {
  'Haircut & Styling': {
    steps: [
      { title: 'Choose a plan', description: 'Pick the cut you want. Each plan shows what it covers, how long it takes and what it costs before you add it.' },
      { title: 'Pick a date and time', description: 'You choose the slot when you add the plan to your cart, so the visit lands on a time you are home.' },
      { title: 'A verified provider accepts', description: 'The request goes out to salon professionals who cover your area. The booking is confirmed once one of them accepts it.' },
      { title: 'The stylist comes to you', description: 'They arrive at the address you booked with their own tools, so a chair with room to work around it is all you need ready.' },
    ],
    aftercare: [
      { title: 'Wait before the first wash', tip: 'Give the skin a few hours to settle before you wash your hair, and skip hot water on the first rinse.' },
      { title: 'Use less product, not more', tip: 'A fresh cut holds its shape on its own. Start with a small amount of wax or gel and add only if it needs it.' },
      { title: 'Comb in the direction of the cut', tip: 'Drying and combing the hair the way the stylist cut it is what keeps the shape looking intentional for longer.' },
      { title: 'Book the next trim early', tip: 'Necklines and side parts lose their edge first. A trim every four to six weeks keeps the same shape going.' },
    ],
    faqs: [
      { question: 'Does the stylist come home?', answer: 'Yes. This is a home service, so someone needs to be at the booked address with a chair and light where you want to sit.' },
      { question: 'What is the difference between the plans?', answer: 'The plans differ in what is included and how long the visit takes. A regular haircut is the cut on its own; the haircut plus wash plan adds a wash and finish; the kids plan is a shorter, quicker cut.' },
      { question: 'How do I pay?', answer: 'You pay online when the booking is confirmed. Cash on delivery is not offered on new bookings.' },
      { question: 'What if nobody covers my area?', answer: 'You will be told at the point you add the plan, before anything is charged. You can then try a different time or keep the plan in your cart and check back.' },
    ],
  },
  'Head & Body Massage': {
    steps: [
      { title: 'Choose the type of massage', description: 'A head massage on its own, a full body session, or one with aroma oil. Each plan lists how long it runs.' },
      { title: 'Pick a date and time', description: 'Choose a slot when you can be uninterrupted. The session runs for the full duration shown on the plan.' },
      { title: 'A verified therapist accepts', description: 'Your request goes to therapy professionals who serve your area, and the booking confirms once one accepts.' },
      { title: 'The therapist comes to you', description: 'They bring the oil and linens the plan calls for, so you need a comfortable space to lie down and a towel or two.' },
    ],
    aftercare: [
      { title: 'Drink water', tip: 'Massage moves fluid through the body. A glass or two of water after the session helps you avoid feeling stiff or light-headed.' },
      { title: 'Skip the shower for a few hours', tip: 'If the session used oil, leave it on. Rushing it off in hot water takes the moisturising with it.' },
      { title: 'Do not exercise straight away', tip: 'Warm muscles need a couple of hours to settle. Save the gym or a run for later in the day.' },
      { title: 'Rest if you feel loose', tip: 'A deeply relaxed feeling after a long session is normal. Do not force a busy schedule into the same evening.' },
    ],
    faqs: [
      { question: 'Is this a medical treatment?', answer: 'No. This is a relaxation and wellness service. If you have an injury, a skin condition or are pregnant, tell the therapist before the session and check with your doctor first.' },
      { question: 'Which plan should I pick?', answer: 'A head massage is the shortest and works on the scalp, neck and shoulders. The full body plan runs longer and covers the back, legs and arms. The aroma oil plan adds oil work.' },
      { question: 'Do I need to provide anything?', answer: 'A comfortable space to lie down and a towel or two. The therapist brings the oil and their own equipment.' },
      { question: 'Can I reschedule?', answer: 'You can change the booking from your account while the visit is still upcoming, subject to the cancellation policy shown at the time of booking.' },
    ],
  },
  'Light Installation': {
    steps: [
      { title: 'Choose the job', description: 'A new fitting, a repair or replacement, or a decorative run. Each plan lists the scope and how long the visit takes.' },
      { title: 'Describe the job when you book', description: 'Notes on the fixture, the room and the wiring help the electrician arrive with the right parts and tools.' },
      { title: 'Pick a date and time', description: 'Choose a slot when the space is accessible and someone can let the electrician in.' },
      { title: 'A verified electrician accepts', description: 'The request goes to licensed electricians who cover your area, and the booking confirms once one accepts it.' },
      { title: 'Installation and testing', description: 'The work is done at the fitting point, then switched on and tested in front of you before the visit ends.' },
    ],
    aftercare: [
      { title: 'Test the fitting the same day', tip: 'Check every light you had installed or repaired, including any dimmer or remote, while the electrician is still reachable.' },
      { title: 'Keep the old fittings', tip: 'Hold on to the fixtures and packaging that came with the new ones until you are sure the warranty is not needed.' },
      { title: 'Watch for warning signs', tip: 'Flickering, a warm plate or a burning smell means the circuit needs looking at. Switch the point off and raise it with the electrician.' },
      { title: 'Do not open the panel yourself', tip: 'Anything that needs the main board or a new circuit point should go back through a professional.' },
    ],
    faqs: [
      { question: 'Does this include the light fixture?', answer: 'The plan price covers the installation work. Fixtures, wires and extra parts are not included unless you arranged them with the electrician at the time of booking.' },
      { question: 'What is the difference between the plans?', answer: 'Basic installation is a single fitting put in place. Repair and replacement covers a faulty point or swapping an old fixture. The decorative plan is a longer job on multiple lights or a feature run.' },
      { question: 'Is the work safe and tested?', answer: 'The electrician isolates the circuit before working and tests the fitting with you after it is on. Safety is part of the service description.' },
      { question: 'How do I pay?', answer: 'You pay online when the booking is confirmed. Cash on delivery is not offered on new bookings.' },
    ],
  },
  'Facial & Skin Care': {
    steps: [
      { title: 'Choose a facial', description: 'Fruit, ayurvedic or the longer Japanese facial. Each plan shows what it involves and how long it runs.' },
      { title: 'Say what your skin needs', description: 'Notes on sensitivity, pigmentation or breakouts let the aesthetician choose the right products for the visit.' },
      { title: 'Pick a date and time', description: 'Book a slot when you can relax for the full duration shown on the plan.' },
      { title: 'A verified aesthetician accepts', description: 'Your request goes to skin and beauty professionals who serve your area, and the booking confirms once one accepts.' },
      { title: 'The treatment at your home', description: 'They bring their own products and tools, so you need a comfortable place to sit or lie down and good light.' },
    ],
    aftercare: [
      { title: 'Leave it alone for a day', tip: 'Skip makeup, strong actives and exfoliating for the rest of the day so your skin can settle after the treatment.' },
      { title: 'Use sunscreen', tip: 'Freshly treated skin is more reactive to the sun. Apply sunscreen the next morning, even indoors near windows.' },
      { title: 'Do not pick at breakouts', tip: 'A facial can bring small spots to the surface. Let them settle rather than squeezing them the same day.' },
      { title: 'Drink water and rest', tip: 'Hydration keeps the glow going. Avoid heavy sweating, saunas or a hard workout straight after the session.' },
    ],
    faqs: [
      { question: 'Which facial should I choose?', answer: 'The fruit facial is the lighter, shorter option. The ayurvedic plan uses herb-based products and takes a little longer. The Japanese facial is the longest session and the most intensive of the three.' },
      { question: 'Is it suitable for sensitive skin?', answer: 'Tell the aesthetician about allergies or sensitive skin when you book, and mention it again at the start of the visit so they can patch-test or change products.' },
      { question: 'Are the products included?', answer: 'Yes, the products and tools used during the session come with the aesthetician. The plan price covers the treatment.' },
      { question: 'How often can I book one?', answer: 'Most people space facials four weeks apart. Your aesthetician can advise on the right gap for your skin type.' },
    ],
  },
};

const adminHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
});

async function main() {
  console.log('=== SERVICE DETAIL CONTENT FLOW (migration 078) ===\n');

  const adminRes = await pool.query(
    "SELECT id, admin_role, token_version FROM auth.admins WHERE LOWER(email) = 'admin@bharatclap.com' AND status = 'active' AND deleted_at IS NULL"
  );
  assert.ok(adminRes.rows.length > 0, 'An active admin must exist to test the CMS write path');
  const admin = adminRes.rows[0];
  const adminToken = jwt.sign(
    {
      id: admin.id,
      role: 'admin',
      subject_type: 'admin',
      admin_role: admin.admin_role,
      token_version: admin.token_version,
    },
    process.env.JWT_SECRET,
    { expiresIn: '15m' }
  );

  const services = await pool.query(
    `SELECT s.id, s.service_name, c.slug
       FROM catalog.services s
       JOIN catalog.categories c ON c.id = s.category_id
      WHERE s.deleted_at IS NULL AND c.slug = ANY($1) AND s.service_name = ANY($2)
      ORDER BY c.slug, s.service_name`,
    [FEATURED_SLUGS, Object.keys(CONTENT_BY_SERVICE)]
  );
  assert.strictEqual(
    services.rows.length,
    Object.keys(CONTENT_BY_SERVICE).length,
    `Expected exactly one row per authored service, got: ${services.rows
      .map((r) => `${r.service_name} (${r.slug})`)
      .join(', ')}`
  );

  // 1. The admin write path is closed to anonymous callers.
  console.log('[1] Admin write path requires an admin token...');
  const first = services.rows[0];
  const anonymous = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ steps: [{ title: 'should not be saved' }] }),
  });
  assert.strictEqual(anonymous.status, 401, 'Anonymous PUT must be 401');
  console.log('  PASS: anonymous PUT rejected with 401\n');

  // 2. Bad input is refused before anything is deleted.
  console.log('[2] Validation refuses a row with no title...');
  const invalid = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify({ steps: [{ title: '   ', description: 'blank title' }] }),
  });
  assert.strictEqual(invalid.status, 400, 'A step without a title must be 400');
  const invalidBody = await invalid.json();
  assert.ok(invalidBody.message, 'The 400 must explain itself');
  console.log(`  PASS: 400 - ${invalidBody.message}\n`);

  // 3. Full write for every featured service, then read it back publicly.
  console.log('[3] Writing content and reading it back through the public route...');
  for (const service of services.rows) {
    const authored = CONTENT_BY_SERVICE[service.service_name];
    const put = await fetch(`${API}/services/${service.id}/content/admin`, {
      method: 'PUT',
      headers: adminHeaders(adminToken),
      body: JSON.stringify(authored),
    });
    // Read the body once, and survive a non-JSON answer from a crashed hop.
    const putText = await put.text();
    let saved;
    try {
      saved = JSON.parse(putText);
    } catch {
      saved = { unexpectedBody: putText.slice(0, 200) };
    }
    assert.strictEqual(put.status, 200, `PUT failed for ${service.service_name}: ${putText.slice(0, 200)}`);
    assert.strictEqual(saved.steps.length, authored.steps.length, `steps count for ${service.service_name}`);
    assert.strictEqual(saved.aftercare.length, authored.aftercare.length, `aftercare count for ${service.service_name}`);
    assert.strictEqual(saved.faqs.length, authored.faqs.length, `faqs count for ${service.service_name}`);
    // Order must survive the round trip, since the sheet numbers the steps.
    saved.steps.forEach((step, index) => {
      assert.strictEqual(step.display_order, index, `step order for ${service.service_name}`);
      assert.strictEqual(step.title, authored.steps[index].title, `step title for ${service.service_name}`);
    });

    const publicRes = await fetch(`${API}/services/${service.id}/content`);
    assert.strictEqual(publicRes.status, 200, `public GET failed for ${service.service_name}`);
    const publicBody = await publicRes.json();
    // A cached empty payload would prove invalidation did not run.
    assert.strictEqual(publicBody.steps.length, authored.steps.length, `public steps for ${service.service_name}`);
    assert.strictEqual(publicBody.faqs.length, authored.faqs.length, `public faqs for ${service.service_name}`);
    console.log(
      `  PASS: ${service.service_name} - ${publicBody.steps.length} steps, ${publicBody.aftercare.length} aftercare, ${publicBody.faqs.length} faqs`
    );
  }
  console.log('');

  // 4. A partial save must not clear the sections it did not send.
  console.log('[4] Saving one section leaves the others alone...');
  const before = await (await fetch(`${API}/services/${first.id}/content`)).json();
  const partial = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify({ faqs: [{ question: 'Only one question now?', answer: 'The other sections must still be there.' }] }),
  });
  assert.strictEqual(partial.status, 200, 'Partial PUT must succeed');
  const partialBody = await partial.json();
  assert.strictEqual(partialBody.faqs.length, 1, 'the sent section is replaced');
  assert.strictEqual(partialBody.steps.length, before.steps.length, 'steps untouched by a faqs-only save');
  assert.strictEqual(partialBody.aftercare.length, before.aftercare.length, 'aftercare untouched by a faqs-only save');
  console.log('  PASS: faqs replaced, steps and aftercare intact\n');

  // 5. An invisible row reaches the admin list but not the customer sheet.
  console.log('[5] Hidden rows stay out of the public payload...');
  const authored = CONTENT_BY_SERVICE[first.service_name];
  const withHidden = {
    steps: authored.steps.map((step, index) => ({ ...step, is_active: index !== 1 })),
  };
  const hideRes = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify(withHidden),
  });
  assert.strictEqual(hideRes.status, 200, 'PUT with a hidden row must succeed');
  const hiddenAdmin = await (
    await fetch(`${API}/services/${first.id}/content/admin`, { headers: adminHeaders(adminToken) })
  ).json();
  const hiddenPublic = await (await fetch(`${API}/services/${first.id}/content`)).json();
  assert.strictEqual(hiddenAdmin.steps.length, authored.steps.length, 'admin sees drafts and hidden rows');
  assert.strictEqual(hiddenPublic.steps.length, authored.steps.length - 1, 'public hides the inactive row');
  console.log(`  PASS: admin ${hiddenAdmin.steps.length} rows, public ${hiddenPublic.steps.length} rows\n`);

  // 6. Restore the full authored set, so the sheet shows the real thing.
  console.log('[6] Restoring the full content set...');
  const restore = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify(authored),
  });
  assert.strictEqual(restore.status, 200, 'restore PUT must succeed');
  const restored = await (await fetch(`${API}/services/${first.id}/content`)).json();
  assert.strictEqual(restored.steps.length, authored.steps.length, 'restored step count');
  assert.strictEqual(restored.faqs.length, authored.faqs.length, 'restored faq count');
  console.log('  PASS\n');

  // 7. The legacy id and a bad id both behave.
  console.log('[7] Unknown service ids answer 404, not a crash...');
  const missing = await fetch(`${API}/services/00000000-0000-4000-8000-000000000000/content`);
  assert.strictEqual(missing.status, 404, 'unknown service content must be 404');
  console.log('  PASS: 404 for an unknown service\n');

  // 8. A step illustration goes through the real image pipeline, is served back
  //    from its own folder, and is deleted again once nothing points at it.
  console.log('[8] Step image: data URI -> /uploads/service-content -> orphan cleanup...');
  const onePixelPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const withImage = {
    steps: [
      { ...authored.steps[0], image: onePixelPng },
      ...authored.steps.slice(1),
    ],
  };
  const imagePut = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify(withImage),
  });
  const imageBody = await imagePut.text();
  assert.strictEqual(imagePut.status, 200, `step image PUT failed: ${imageBody.slice(0, 200)}`);
  const stored = JSON.parse(imageBody);
  const storedImage = stored.steps[0].image;
  assert.ok(
    /^\/uploads\/service-content\/[\w-]+\.webp$/.test(storedImage),
    `expected a webp under /uploads/service-content, got ${storedImage}`
  );
  const onDisk = path.resolve(
    __dirname,
    '../catalog-service',
    storedImage.replace(/^\/uploads/, 'uploads')
  );
  assert.ok(fs.existsSync(onDisk), `the stored file must exist on disk: ${onDisk}`);

  const catalogOrigin = new URL(API).origin.replace(':5000', ':5002');
  const served = await fetch(`${catalogOrigin}${storedImage}`);
  assert.strictEqual(served.status, 200, 'the stored step image must be served');
  console.log(`  stored + served: ${storedImage} (${served.headers.get('content-type')})`);

  // Dropping the image from the same section should collect the orphan.
  const dropped = await fetch(`${API}/services/${first.id}/content/admin`, {
    method: 'PUT',
    headers: adminHeaders(adminToken),
    body: JSON.stringify({ steps: authored.steps }),
  });
  assert.strictEqual(dropped.status, 200, 'PUT without the image must succeed');
  const droppedBody = await dropped.json();
  assert.strictEqual(droppedBody.steps[0].image, '', 'the row no longer references the image');
  // Cleanup is best-effort and async, so give it a moment before judging.
  for (let i = 0; i < 10 && fs.existsSync(onDisk); i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(!fs.existsSync(onDisk), `the orphan should be collected: ${storedImage}`);
  console.log('  PASS: image stored, served, then collected when unreferenced\n');

  const counts = await pool.query(`
    SELECT (SELECT count(*) FROM catalog.service_steps)      AS steps,
           (SELECT count(*) FROM catalog.service_aftercare_tips) AS aftercare,
           (SELECT count(*) FROM catalog.service_faqs)       AS faqs
  `);
  console.log('Stored rows:', JSON.stringify(counts.rows[0]));
  console.log('\n=== ALL SERVICE CONTENT CHECKS PASSED ===');
}

main()
  .catch((err) => {
    console.error('\nCHECK FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
