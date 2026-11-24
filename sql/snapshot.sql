-- Incremental snapshot pipeline
-- Inserts new rows from live views into snapshot tables using watermark pattern

-- Vehicles: cars results (feed-level data)
INSERT INTO vehicles_cars_results_all_snapshot
SELECT * FROM vehicles_cars_results_all
WHERE seen_at >= COALESCE((SELECT MAX(seen_at) FROM vehicles_cars_results_all_snapshot WHERE seen_at IS NOT NULL), '1970-01-01'::timestamptz) - interval '5 seconds'
ON CONFLICT (token, seen_at) DO NOTHING;

-- Vehicles: cars items (item-level data)
INSERT INTO vehicles_cars_items_all_snapshot
SELECT * FROM vehicles_cars_items_all
WHERE seen_at >= COALESCE((SELECT MAX(seen_at) FROM vehicles_cars_items_all_snapshot WHERE seen_at IS NOT NULL), '1970-01-01'::timestamptz) - interval '5 seconds'
ON CONFLICT (token, seen_at) DO NOTHING;

-- Real estate: results
INSERT INTO realestate_results_all_snapshot
SELECT * FROM realestate_results
WHERE seen_at >= COALESCE((SELECT MAX(seen_at) FROM realestate_results_all_snapshot WHERE seen_at IS NOT NULL), '1970-01-01'::timestamptz) - interval '5 seconds'
ON CONFLICT (token, seen_at) DO NOTHING;

-- Real estate: recommendations/listings
INSERT INTO realestate_recommendations_listings_all_snapshot
SELECT * FROM realestate_recommendations_listings
WHERE seen_at >= COALESCE((SELECT MAX(seen_at) FROM realestate_recommendations_listings_all_snapshot WHERE seen_at IS NOT NULL), '1970-01-01'::timestamptz) - interval '5 seconds'
ON CONFLICT (token, seen_at) DO NOTHING;

-- Market riding tool
INSERT INTO market_riding_tool_results_all_snapshot
SELECT * FROM market_riding_tool_results
WHERE seen_at >= COALESCE((SELECT MAX(seen_at) FROM market_riding_tool_results_all_snapshot WHERE seen_at IS NOT NULL), '1970-01-01'::timestamptz) - interval '5 seconds'
ON CONFLICT (token, seen_at) DO NOTHING;
