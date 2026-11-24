-- config: _meta
INSERT INTO _meta (key, value)
VALUES
  ('r_backup_last_id', '256665'),
  ('running_build_sha', '9e04f90ddd3d48924618a8cf1ef34d296e39826f'),
  ('schema_version', '26'),
  ('snap_ingest_cursor:ig_following_snapshot', '254776'),
  ('snap_ingest_cursor:ig_post_images_snapshot', '254776'),
  ('snap_ingest_cursor:ig_search_posts_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_market_computer_components_results_all_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_market_riding_tool_results_all_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_realestate_recommendations_listings_all_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_realestate_results_all_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_vehicles_cars_items_all_snapshot', '254776'),
  ('snap_ingest_cursor:yad2_vehicles_cars_results_all_snapshot', '254776'),
  ('snap_ingest_window:ig_following_snapshot', '4100'),
  ('snap_ingest_window:ig_post_images_snapshot', '12100'),
  ('snap_ingest_window:ig_search_posts_snapshot', '4100'),
  ('snap_ingest_window:yad2_market_computer_components_results_all_snapshot', '4100'),
  ('snap_ingest_window:yad2_market_riding_tool_results_all_snapshot', '4100'),
  ('snap_ingest_window:yad2_realestate_recommendations_listings_all_snapshot', '3550'),
  ('snap_ingest_window:yad2_realestate_results_all_snapshot', '3499'),
  ('snap_ingest_window:yad2_vehicles_cars_items_all_snapshot', '4100'),
  ('snap_ingest_window:yad2_vehicles_cars_results_all_snapshot', '4100')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
