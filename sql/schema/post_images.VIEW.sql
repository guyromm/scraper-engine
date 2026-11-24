-- post_images (SQLite)
CREATE VIEW post_images AS
 -- ONE ROW PER IMAGE, not per post. A post is NOT one picture: carousels (media_type 8) carry up to
 -- 10 children and measured payloads here hold 2-8 of them, so a single cover column would silently
 -- discard most of the images we already capture. Long/tall by design (see the time-series rule):
 -- (shortcode, img_idx) is the identity, so a carousel with 8 children is 8 rows.
 --
 -- FIELD NAME TRAP: the url lives under `image_versions2.candidates[]`. `display_uri` is a DIFFERENT
 -- field and is usually null, and there is NO `display_url` at all — searching for the obvious name
 -- finds nothing and reads as "Instagram does not give us images", which is wrong. candidates[0] is
 -- the largest rendition.
 --
 -- CDN URLS ARE SIGNED AND EXPIRE. Treat a row as a pointer that goes stale, never as an archive:
 -- anything wanting the pixels must fetch soon after capture, or re-derive from a newer capture.
 --
 -- VIDEOS (media_type 2) have no still here; their `image_versions2` is the poster frame, which IS
 -- a usable image for tagging, so it is included and flagged by media_type.
 SELECT
   r.id                                        AS req_id,
   r.ts                                        AS seen_at,
   e.value ->> '$.node.code'                   AS shortcode,
   e.value ->> '$.node.pk'                     AS post_pk,
   0                                           AS img_idx,      -- 0 = the post's own/cover image
   e.value ->> '$.node.media_type'             AS media_type,
   e.value ->> '$.node.image_versions2.candidates[0].url'   AS image_url,
   e.value ->> '$.node.original_width'         AS image_width,
   e.value ->> '$.node.original_height'        AS image_height
  FROM r, json_each(r.v, '$.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges') e
  WHERE r.op IN ('PolarisProfilePostsQuery', 'PolarisProfilePostsTabContentQuery_connection')
    AND r.s = 200
    AND e.value ->> '$.node.image_versions2.candidates[0].url' IS NOT NULL
 UNION ALL
 -- Carousel children. img_idx is 1-based here so it never collides with the cover row above.
 SELECT
   r.id                                        AS req_id,
   r.ts                                        AS seen_at,
   e.value ->> '$.node.code'                   AS shortcode,
   e.value ->> '$.node.pk'                     AS post_pk,
   c.key + 1                                   AS img_idx,
   c.value ->> '$.media_type'                  AS media_type,
   c.value ->> '$.image_versions2.candidates[0].url'         AS image_url,
   c.value ->> '$.original_width'              AS image_width,
   c.value ->> '$.original_height'             AS image_height
  FROM r,
       json_each(r.v, '$.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges') e,
       json_each(e.value, '$.node.carousel_media') c
  WHERE r.op IN ('PolarisProfilePostsQuery', 'PolarisProfilePostsTabContentQuery_connection')
    AND r.s = 200
    AND c.value ->> '$.image_versions2.candidates[0].url' IS NOT NULL;
