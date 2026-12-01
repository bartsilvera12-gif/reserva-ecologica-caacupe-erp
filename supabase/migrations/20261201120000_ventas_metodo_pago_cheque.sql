-- Forma de pago CHEQUE en ventas, con numero de cheque y fecha del mismo.
--
-- Pedido del cliente: al facturar una venta, poder cobrar con cheque y dejar
-- asentado el N° de cheque y su fecha (que en cheques diferidos NO coincide con
-- la fecha de acreditacion ya existente — por eso van columnas propias y no se
-- reusa `referencia` / `fecha_acreditacion`).
--
-- Solo schema reservacaacupe. Idempotente. No toca SIFEN ni reglas fiscales:
-- el metodo de pago del ERP es dato comercial/conciliacion, el DE electronico
-- arma su propia condicion de venta.

DO $$
DECLARE
  con_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'reservacaacupe') THEN
    RETURN;
  END IF;

  -- ==========================================================================
  -- 1) ventas.metodo_pago — admitir 'cheque'
  --    El CHECK puede no existir (tabla creada sin el) o tener nombre distinto;
  --    lo buscamos por catalogo en vez de asumir el nombre.
  -- ==========================================================================
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = 'reservacaacupe'
     AND t.relname = 'ventas'
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) ILIKE '%metodo_pago%'
   LIMIT 1;

  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE reservacaacupe.ventas DROP CONSTRAINT %I', con_name);
  END IF;

  ALTER TABLE reservacaacupe.ventas
    ADD CONSTRAINT ventas_metodo_pago_check
    CHECK (metodo_pago IS NULL OR metodo_pago IN
      ('efectivo', 'transferencia', 'tarjeta', 'cheque'));

  -- ==========================================================================
  -- 2) ventas_pagos_detalle — admitir 'cheque' + columnas propias del cheque
  -- ==========================================================================
  con_name := NULL;
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = 'reservacaacupe'
     AND t.relname = 'ventas_pagos_detalle'
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) ILIKE '%metodo_pago%'
   LIMIT 1;

  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE reservacaacupe.ventas_pagos_detalle DROP CONSTRAINT %I', con_name);
  END IF;

  ALTER TABLE reservacaacupe.ventas_pagos_detalle
    ADD CONSTRAINT ventas_pagos_detalle_metodo_pago_check
    CHECK (metodo_pago IN
      ('efectivo', 'transferencia', 'tarjeta', 'cheque', 'qr', 'billetera', 'otro'));

  -- Datos del cheque. NULL para el resto de los metodos.
  ALTER TABLE reservacaacupe.ventas_pagos_detalle
    ADD COLUMN IF NOT EXISTS cheque_numero text,
    ADD COLUMN IF NOT EXISTS cheque_fecha   date;

  -- Indice para el reporte tipico "cheques a cobrar por fecha".
  CREATE INDEX IF NOT EXISTS idx_ventas_pagos_detalle_cheque
    ON reservacaacupe.ventas_pagos_detalle (empresa_id, cheque_fecha)
    WHERE metodo_pago = 'cheque';
END $$;

COMMENT ON COLUMN reservacaacupe.ventas_pagos_detalle.cheque_numero IS
  'N° de cheque cuando metodo_pago = cheque. NULL en los demas metodos.';
COMMENT ON COLUMN reservacaacupe.ventas_pagos_detalle.cheque_fecha IS
  'Fecha del cheque (la impresa en el documento). En cheques diferidos NO es la fecha de acreditacion.';
