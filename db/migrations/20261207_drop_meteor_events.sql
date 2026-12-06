-- Revierte el evento del meteorito: elimina su tabla e índice.
DROP INDEX IF EXISTS idx_meteor_events_user;
DROP TABLE IF EXISTS meteor_events;
