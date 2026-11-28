-- Reinicio de partidas de prueba para aplicar el modelo de recursos por planeta.
-- Conserva todas las cuentas, sesiones, roles, permisos, wallets e historiales de movimientos.
-- Cada jugador creará una partida nueva al volver a entrar al juego.

DELETE FROM save_queue_checks;
DELETE FROM save_checks;
DELETE FROM saves;
