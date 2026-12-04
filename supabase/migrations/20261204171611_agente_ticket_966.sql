-- Cambios de estructura aplicados por el Agente IA (ticket #966, reserva-ecologica-caacupe-erp). Ya están en la base.

-- Guardar fecha de recepción, depósito y acreditación real del cheque
alter table reservacaacupe.cheques add column if not exists fecha_recepcion date, add column if not exists fecha_deposito date, add column if not exists fecha_acreditacion date;

-- Permitir el estado Depositado
alter table reservacaacupe.cheques drop constraint if exists cheques_estado_check, add constraint cheques_estado_check check (estado in ('pendiente','depositado','acreditado','debitado','rechazado','anulado'));
