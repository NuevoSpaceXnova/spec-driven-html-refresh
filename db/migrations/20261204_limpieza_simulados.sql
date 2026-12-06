-- Limpieza de datos simulados en las partidas (revisión del 4/12/2026).
-- Quita el ranking de rivales inventados y las alianzas en las que no está el propio jugador ("Tú").
-- No cambia la versión de la partida: el servidor aplica la misma regla al leer y al guardar.
UPDATE saves
SET data = json_set(
  json_set(data, '$.ranking', json('{"rivals":[]}')),
  '$.alliances',
  json((SELECT COALESCE(json_group_array(json(a.value)), '[]')
          FROM json_each(json_extract(data, '$.alliances')) AS a
         WHERE EXISTS (SELECT 1 FROM json_each(json_extract(a.value, '$.members')) AS m WHERE m.value = 'Tú')))
)
WHERE json_extract(data, '$.ranking.rivals') IS NOT NULL
   OR json_array_length(json_extract(data, '$.alliances')) > 0;
