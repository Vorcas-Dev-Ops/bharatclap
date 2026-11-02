-- 042_category_slug_soft_delete_index.sql
-- Allow category slugs to be reused after a category is soft-deleted,
-- matching the partial unique index behavior of ux_category_name.

DROP INDEX IF EXISTS catalog.ux_category_slug;
CREATE UNIQUE INDEX ux_category_slug ON catalog.categories (slug) 
    WHERE deleted_at IS NULL AND slug IS NOT NULL;
