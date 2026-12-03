-- 046_seed_bengaluru_locations.sql
-- Seed auth.locations with Bengaluru service areas so the provider
-- "Select Work Locations" onboarding screen (GET /api/locations) returns data.
-- Idempotent: only inserts rows whose (name, city) pair is not already present.
-- Portable: some databases (e.g. non-PostGIS builds) do not have the
-- `location` geography column, so we detect it and insert accordingly.

BEGIN;

CREATE TEMP TABLE _seed_locations ON COMMIT DROP AS
SELECT * FROM (VALUES
    -- name,                city,        state,       pincode,   lat,      lng,      radius
    ('K R Puram',           'Bengaluru', 'Karnataka', '560036', 13.0100::float8, 77.7000::float8, 5000),
    ('Whitefield',          'Bengaluru', 'Karnataka', '560066', 12.9698, 77.7500, 6000),
    ('Marathahalli',        'Bengaluru', 'Karnataka', '560037', 12.9580, 77.7010, 5000),
    ('Brookefield',         'Bengaluru', 'Karnataka', '560048', 12.9500, 77.7200, 5000),
    ('Mahadevapura',        'Bengaluru', 'Karnataka', '560048', 12.9700, 77.7100, 5000),
    ('Koramangala',         'Bengaluru', 'Karnataka', '560034', 12.9352, 77.6245, 5000),
    ('Indiranagar',         'Bengaluru', 'Karnataka', '560038', 12.9784, 77.6408, 4000),
    ('Domlur',              'Bengaluru', 'Karnataka', '560071', 12.9600, 77.6400, 4000),
    ('Ejipura',             'Bengaluru', 'Karnataka', '560033', 12.9800, 77.6200, 4000),
    ('HSR Layout',          'Bengaluru', 'Karnataka', '560102', 12.9121, 77.6446, 5000),
    ('BTM Layout',          'Bengaluru', 'Karnataka', '560076', 12.9166, 77.6100, 4000),
    ('Jayanagar',           'Bengaluru', 'Karnataka', '560011', 12.9250, 77.5938, 5000),
    ('Banashankari',        'Bengaluru', 'Karnataka', '560050', 12.9500, 77.5500, 5000),
    ('Basavanagudi',        'Bengaluru', 'Karnataka', '560004', 12.9574, 77.5719, 4000),
    ('JP Nagar',            'Bengaluru', 'Karnataka', '560078', 12.9060, 77.5900, 5000),
    ('Vijayanagar',         'Bengaluru', 'Karnataka', '560040', 12.9700, 77.5400, 5000),
    ('Malleshwaram',        'Bengaluru', 'Karnataka', '560003', 13.0055, 77.5713, 5000),
    ('Rajajinagar',         'Bengaluru', 'Karnataka', '560010', 13.0005, 77.5540, 5000),
    ('Mahalakshmi Puram',   'Bengaluru', 'Karnataka', '560006', 12.9970, 77.5450, 4000),
    ('Peenya',              'Bengaluru', 'Karnataka', '560058', 13.0280, 77.5300, 6000),
    ('Yelahanka',           'Bengaluru', 'Karnataka', '560064', 13.1010, 77.5950, 6000),
    ('Hebbal',              'Bengaluru', 'Karnataka', '560024', 13.0330, 77.5860, 5000),
    ('Thanisandra',         'Bengaluru', 'Karnataka', '560077', 13.0700, 77.6000, 5000),
    ('Kempegowda Layout',   'Bengaluru', 'Karnataka', '560300', 13.0600, 77.6500, 6000),
    ('Kammagondanahalli',   'Bengaluru', 'Karnataka', '560059', 13.0150, 77.6400, 5000),
    ('Frazer Town',         'Bengaluru', 'Karnataka', '560005', 13.0080, 77.6160, 4000),
    ('Shivajinagar',        'Bengaluru', 'Karnataka', '560001', 12.9900, 77.6000, 4000),
    ('C V Raman Nagar',     'Bengaluru', 'Karnataka', '560093', 12.9750, 77.6600, 4000),
    ('Ramamurthy Nagar',    'Bengaluru', 'Karnataka', '560016', 13.0050, 77.6800, 5000),
    ('Bellandur',           'Bengaluru', 'Karnataka', '560103', 12.9280, 77.6800, 5000),
    ('Sarjapur Road',       'Bengaluru', 'Karnataka', '560035', 12.9000, 77.6900, 6000),
    ('Electronic City',     'Bengaluru', 'Karnataka', '560100', 12.8450, 77.6670, 6000),
    ('Hoskote',             'Bengaluru', 'Karnataka', '560071', 13.0780, 77.7930, 6000),
    ('Devanahalli',         'Bengaluru', 'Karnataka', '562110', 13.2440, 77.7160, 6000)
) AS v(name, city, state, pincode, lat, lng, radius);

DO $$
DECLARE
    has_location boolean;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'auth' AND table_name = 'locations' AND column_name = 'location'
    ) INTO has_location;

    IF has_location THEN
        INSERT INTO auth.locations (name, city, state, pincode, latitude, longitude, location, service_radius, status)
        SELECT s.name, s.city, s.state, s.pincode, s.lat, s.lng,
               ST_SetSRID(ST_MakePoint(s.lng, s.lat), 4326)::geography, s.radius, 'active'
        FROM _seed_locations s
        WHERE NOT EXISTS (
            SELECT 1 FROM auth.locations l
            WHERE lower(l.name) = lower(s.name) AND lower(l.city) = lower(s.city)
        );
    ELSE
        INSERT INTO auth.locations (name, city, state, pincode, latitude, longitude, service_radius, status)
        SELECT s.name, s.city, s.state, s.pincode, s.lat, s.lng, s.radius, 'active'
        FROM _seed_locations s
        WHERE NOT EXISTS (
            SELECT 1 FROM auth.locations l
            WHERE lower(l.name) = lower(s.name) AND lower(l.city) = lower(s.city)
        );
    END IF;
END $$;

COMMIT;
