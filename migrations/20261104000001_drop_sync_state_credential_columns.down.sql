-- k9o-linear: restore the two columns as nullable. The dropped data is not recoverable and was never populated by this extension.
ALTER TABLE linear_sync_state ADD COLUMN IF NOT EXISTS access_token_ct TEXT;
ALTER TABLE linear_sync_state ADD COLUMN IF NOT EXISTS access_token_key_id TEXT;
