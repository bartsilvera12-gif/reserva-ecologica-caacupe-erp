-- Cambios de estructura aplicados por el Agente IA (ticket #1085, reserva-ecologica-caacupe-erp). Ya están en la base.

-- Guardar las retenciones de IVA que descuentan los clientes al pagar, sin movimiento bancario.
create table if not exists reservacaacupe.recibos_retenciones_iva (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null,
  sucursal_id uuid,
  recibo_id uuid not null,
  cliente_id uuid not null,
  cuenta_por_cobrar_id uuid not null,
  numero_comprobante text not null,
  fecha_retencion date not null,
  monto numeric not null check (monto > 0),
  porcentaje numeric,
  anulado boolean not null default false,
  anulado_at timestamptz,
  anulado_motivo text,
  usuario_nombre text,
  created_at timestamptz not null default now()
);
grant INSERT, SELECT, UPDATE, DELETE on "reservacaacupe".recibos_retenciones_iva to anon;
grant INSERT, SELECT, UPDATE, DELETE on "reservacaacupe".recibos_retenciones_iva to authenticated;
grant DELETE, INSERT, SELECT, UPDATE on "reservacaacupe".recibos_retenciones_iva to authenticator;
grant INSERT, SELECT, UPDATE, DELETE on "reservacaacupe".recibos_retenciones_iva to service_role;
alter table "reservacaacupe".recibos_retenciones_iva enable row level security;
create policy recibos_retenciones_iva_all_1 on "reservacaacupe".recibos_retenciones_iva for all to public using ((empresa_id = reservacaacupe.empresa_id_actual())) with check ((empresa_id = reservacaacupe.empresa_id_actual()));

-- Búsqueda por recibo y reporte.
create index if not exists recibos_retenciones_iva_recibo_idx on reservacaacupe.recibos_retenciones_iva (empresa_id, recibo_id);
