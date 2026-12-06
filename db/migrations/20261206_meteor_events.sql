-- Evento del meteorito (fase de simulación, 6/12/2026).
-- Tabla nueva: no modifica tablas existentes. IF NOT EXISTS la hace repetible.
CREATE TABLE IF NOT EXISTS meteor_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  outcome TEXT
);
CREATE INDEX IF NOT EXISTS idx_meteor_events_user ON meteor_events (user_id);
