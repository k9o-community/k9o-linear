-- k9o-linear: credentials are kibo:// references only; the sync state table holds no token material.
-- Nothing reads or writes these two columns.
ALTER TABLE linear_sync_state DROP COLUMN IF EXISTS access_token_ct;
ALTER TABLE linear_sync_state DROP COLUMN IF EXISTS access_token_key_id;
