/**
 * Control de cheques emitidos y recibidos.
 * Un cheque pendiente NO toca el saldo. Al confirmarlo (acreditado / debitado) se registra UN solo movimiento
 * en `cuentas_movimientos` (origen "cheque", origen_id = id del cheque) mediante `sincronizarMovimientoOrigen`,
 * que evita duplicados. Cada cambio de estado queda en `cheques_historial` con fecha y usuario.
 */
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { CuentasError, sincronizarMovimientoOrigen } from "./cuentas-pg";

function pool() {
  const p = getChatPostgresPool();
  if (!p) throw new Error("Pool PG no disponible para cheques.");
  return p;
}
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export type ChequeTipo = "recibido" | "emitido";
export type ChequeEstado = "pendiente" | "depositado" | "acreditado" | "debitado" | "rechazado" | "anulado";

export type ChequeFila = {
  id: string;
  tipo: ChequeTipo;
  numero: string;
  banco: string;
  monto: number;
  fecha_prevista: string;
  cuenta_id: string;
  cuenta_nombre: string;
  estado: ChequeEstado;
  origen: string | null;
  origen_id: string | null;
  referencia: string | null;
  observaciones: string | null;
  fecha_recepcion: string | null;
  fecha_deposito: string | null;
  fecha_acreditacion: string | null;
  confirmado_at: string | null;
  confirmado_por: string | null;
  creado_por: string | null;
  /** Días hasta la fecha prevista (negativo = vencido, sin confirmar). Solo para pendientes. */
  dias: number | null;
};

const ORIGENES = new Set(["venta", "compra", "pago", "cobro"]);

export async function listarCheques(
  schemaRaw: string,
  empresaId: string,
  f: { estado?: string | null; tipo?: string | null }
): Promise<ChequeFila[]> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tK = quoteSchemaTable(schema, "cheques");
  const tC = quoteSchemaTable(schema, "cuentas_financieras");
  const { rows } = await pool().query(
    `SELECT k.*, c.nombre AS cuenta_nombre, k.fecha_prevista::text AS fecha_txt, k.fecha_recepcion::text AS fecha_recepcion_txt,
            k.fecha_deposito::text AS fecha_deposito_txt, k.fecha_acreditacion::text AS fecha_acreditacion_txt,
            (k.fecha_prevista - (now() AT TIME ZONE 'America/Asuncion')::date) AS dias
       FROM ${tK} k JOIN ${tC} c ON c.id = k.cuenta_id
      WHERE k.empresa_id=$1::uuid
        AND ($2::text IS NULL OR k.estado=$2::text)
        AND ($3::text IS NULL OR k.tipo=$3::text)
      ORDER BY (k.estado IN ('pendiente','depositado')) DESC, k.fecha_prevista ASC, k.created_at ASC
      LIMIT 500`,
    [empresaId, f.estado || null, f.tipo || null]
  );
  return rows.map((r) => ({
    id: String(r.id),
    tipo: r.tipo as ChequeTipo,
    numero: String(r.numero),
    banco: String(r.banco),
    monto: num(r.monto),
    fecha_prevista: String(r.fecha_txt),
    cuenta_id: String(r.cuenta_id),
    cuenta_nombre: String(r.cuenta_nombre),
    estado: r.estado as ChequeEstado,
    origen: r.origen ?? null,
    origen_id: r.origen_id ?? null,
    referencia: r.referencia ?? null,
    observaciones: r.observaciones ?? null,
    fecha_recepcion: r.fecha_recepcion_txt ?? null,
    fecha_deposito: r.fecha_deposito_txt ?? null,
    fecha_acreditacion: r.fecha_acreditacion_txt ?? null,
    confirmado_at: r.confirmado_at ? new Date(r.confirmado_at as string).toISOString() : null,
    confirmado_por: r.confirmado_por ?? null,
    creado_por: r.creado_por ?? null,
    dias: r.estado === "pendiente" || r.estado === "depositado" ? num(r.dias) : null,
  }));
}

export async function crearCheque(p: {
  schemaRaw: string;
  empresaId: string;
  sucursalId?: string | null;
  usuarioNombre?: string | null;
  tipo: string;
  numero: string;
  banco: string;
  monto: number;
  fechaPrevista: string;
  fechaRecepcion?: string | null;
  fechaDeposito?: string | null;
  cuentaId: string;
  origen?: string | null;
  origenId?: string | null;
  referencia?: string | null;
  observaciones?: string | null;
}): Promise<{ id: string }> {
  const schema = assertAllowedChatDataSchema(p.schemaRaw);
  const tK = quoteSchemaTable(schema, "cheques");
  const tH = quoteSchemaTable(schema, "cheques_historial");
  const tC = quoteSchemaTable(schema, "cuentas_financieras");
  if (p.tipo !== "recibido" && p.tipo !== "emitido") throw new CuentasError(400, "Indicá si el cheque es emitido o recibido.");
  if (!p.numero.trim()) throw new CuentasError(400, "Ingresá el número del cheque.");
  if (!p.banco.trim()) throw new CuentasError(400, "Ingresá el banco del cheque.");
  if (!(num(p.monto) > 0)) throw new CuentasError(400, "El monto debe ser mayor a 0.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fechaPrevista)) throw new CuentasError(400, "Ingresá la fecha prevista.");
  const fechaOk = (v?: string | null) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!fechaOk(p.fechaRecepcion) || !fechaOk(p.fechaDeposito)) throw new CuentasError(400, "Fecha inválida.");
  if (p.origen && !ORIGENES.has(p.origen)) throw new CuentasError(400, "Origen inválido.");

  const { rows: cu } = await pool().query(
    `SELECT activo FROM ${tC} WHERE id=$1::uuid AND empresa_id=$2::uuid`,
    [p.cuentaId, p.empresaId]
  );
  if (!cu[0]) throw new CuentasError(400, "La cuenta elegida no existe.");
  if (!cu[0].activo) throw new CuentasError(400, "La cuenta elegida está inactiva.");

  const { rows: dup } = await pool().query(
    `SELECT 1 FROM ${tK} WHERE empresa_id=$1::uuid AND tipo=$2 AND numero=$3 AND banco=$4 AND estado<>'anulado' LIMIT 1`,
    [p.empresaId, p.tipo, p.numero.trim(), p.banco.trim()]
  );
  if (dup[0]) throw new CuentasError(409, "Ya hay un cheque cargado con ese número y banco.");

  const estadoInicial = p.fechaDeposito && p.tipo === "recibido" ? "depositado" : "pendiente";
  const { rows } = await pool().query(
    `INSERT INTO ${tK} (empresa_id, sucursal_id, tipo, numero, banco, monto, fecha_prevista, cuenta_id, origen, origen_id, referencia, observaciones, creado_por, fecha_recepcion, fecha_deposito, estado)
     VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6::numeric,$7::date,$8::uuid,$9,$10,$11,$12,$13,$14::date,$15::date,$16) RETURNING id`,
    [
      p.empresaId, p.sucursalId ?? null, p.tipo, p.numero.trim(), p.banco.trim(), num(p.monto), p.fechaPrevista, p.cuentaId,
      p.origen || null, p.origenId?.trim() || null, p.referencia?.trim() || null, p.observaciones?.trim() || null, p.usuarioNombre ?? null,
      p.fechaRecepcion || null, p.tipo === "recibido" ? p.fechaDeposito || null : null, estadoInicial,
    ]
  );
  await pool().query(
    `INSERT INTO ${tH} (empresa_id, cheque_id, estado_anterior, estado_nuevo, motivo, usuario_nombre)
     VALUES ($1::uuid,$2::uuid,NULL,$4,'Cheque registrado',$3)`,
    [p.empresaId, rows[0].id, p.usuarioNombre ?? null, estadoInicial]
  );
  return { id: String(rows[0].id) };
}

export type ChequeEmitidoInput = { numero: string; banco: string | null; monto: number; fecha: string };

/** Valida la lista de cheques que manda el formulario (varios cheques en un mismo pago). Devuelve error en texto simple. */
export function parsearChequesEmitidos(raw: unknown): { cheques: ChequeEmitidoInput[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { cheques: [] };
  const out: ChequeEmitidoInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = (raw[i] ?? {}) as Record<string, unknown>;
    const n = i + 1;
    const numero = String(r.numero ?? "").trim().slice(0, 50);
    const banco = String(r.banco ?? "").trim().slice(0, 80) || null;
    const monto = Math.round(num(r.monto));
    const fecha = String(r.fecha ?? "").trim();
    if (!numero) return { error: `Cheque ${n}: ingresá el número.` };
    if (!(monto > 0)) return { error: `Cheque ${n}: el importe debe ser mayor a 0.` };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { error: `Cheque ${n}: ingresá la fecha de débito.` };
    out.push({ numero, banco, monto, fecha });
  }
  const nums = new Set(out.map((c) => c.numero.toLowerCase()));
  if (nums.size !== out.length) return { error: "Hay dos cheques con el mismo número." };
  return { cheques: out };
}

/**
 * Crea (si no existe) el cheque pendiente de una operación del ERP (compra, pago a proveedor, cobro).
 * NO toca el saldo: el movimiento recién se genera al confirmarlo. Idempotente por (origen, origen_id) y
 * por número + banco, así que repetirlo no duplica. Si no se indica banco usa el nombre de la cuenta.
 */
export async function registrarChequeDeOperacion(p: {
  schemaRaw: string;
  empresaId: string;
  sucursalId?: string | null;
  usuarioNombre?: string | null;
  tipo: ChequeTipo;
  numero: string | null | undefined;
  banco?: string | null;
  monto: number;
  fechaPrevista: string | null | undefined;
  cuentaId: string;
  origen: "compra" | "pago" | "cobro" | "venta";
  origenId: string;
  referencia?: string | null;
  observaciones?: string | null;
  /** true = la operación lleva varios cheques: se evita el duplicado por (origen, origen_id, número) en vez de solo por origen. */
  varios?: boolean;
}): Promise<{ accion: "creado" | "existente" }> {
  const schema = assertAllowedChatDataSchema(p.schemaRaw);
  const tK = quoteSchemaTable(schema, "cheques");
  const tC = quoteSchemaTable(schema, "cuentas_financieras");
  const { rows: ya } = await pool().query(
    `SELECT 1 FROM ${tK} WHERE empresa_id=$1::uuid AND origen=$2 AND origen_id=$3 AND tipo=$4 AND estado<>'anulado'
        AND ($5::text IS NULL OR numero=$5::text) LIMIT 1`,
    [p.empresaId, p.origen, p.origenId, p.tipo, p.varios ? (p.numero ?? "").trim() : null]
  );
  if (ya[0]) return { accion: "existente" };
  const { rows: cu } = await pool().query(`SELECT nombre FROM ${tC} WHERE id=$1::uuid AND empresa_id=$2::uuid`, [p.cuentaId, p.empresaId]);
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Asuncion" });
  const fecha = p.fechaPrevista && /^\d{4}-\d{2}-\d{2}/.test(p.fechaPrevista) ? p.fechaPrevista.slice(0, 10) : hoy;
  const numero = (p.numero ?? "").trim() || `S/N ${p.origenId.slice(0, 8)}`;
  const banco = (p.banco ?? "").trim() || String(cu[0]?.nombre ?? "").trim() || "Sin banco";
  try {
    await crearCheque({
      schemaRaw: p.schemaRaw, empresaId: p.empresaId, sucursalId: p.sucursalId, usuarioNombre: p.usuarioNombre,
      tipo: p.tipo, numero, banco, monto: p.monto, fechaPrevista: fecha, cuentaId: p.cuentaId,
      origen: p.origen, origenId: p.origenId, referencia: p.referencia, observaciones: p.observaciones,
    });
  } catch (e) {
    // Ya cargado a mano con ese número y banco: no se duplica.
    if (e instanceof CuentasError && e.status === 409) return { accion: "existente" };
    throw e;
  }
  return { accion: "creado" };
}

/**
 * Cambia el estado de un cheque pendiente.
 *  acreditar (recibido) / debitar (emitido): registra el movimiento en la cuenta (una sola vez).
 *  rechazar / anular: sin movimiento.
 */
export async function resolverCheque(p: {
  schemaRaw: string;
  empresaId: string;
  chequeId: string;
  accion: "confirmar" | "depositar" | "rechazar" | "anular";
  /** YYYY-MM-DD: fecha real de depósito (depositar) o de acreditación/débito (confirmar). */
  fecha?: string | null;
  motivo?: string | null;
  usuarioNombre?: string | null;
}): Promise<{ estado: ChequeEstado }> {
  const schema = assertAllowedChatDataSchema(p.schemaRaw);
  const tK = quoteSchemaTable(schema, "cheques");
  const tH = quoteSchemaTable(schema, "cheques_historial");
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT * FROM ${tK} WHERE id=$1::uuid AND empresa_id=$2::uuid FOR UPDATE`,
      [p.chequeId, p.empresaId]
    );
    const k = rows[0];
    if (!k) throw new CuentasError(404, "Cheque no encontrado.");
    if (p.accion === "depositar" ? k.estado !== "pendiente" : !["pendiente", "depositado"].includes(k.estado)) throw new CuentasError(409, `El cheque ya está ${String(k.estado).toLowerCase()}: no se puede confirmar de nuevo.`);

    let nuevo: ChequeEstado;
    if (p.fecha && !/^\d{4}-\d{2}-\d{2}$/.test(p.fecha)) throw new CuentasError(400, "Fecha inválida.");
    if (p.accion === "depositar") {
      if (k.tipo !== "recibido") throw new CuentasError(400, "Solo los cheques recibidos se depositan.");
      nuevo = "depositado";
    } else if (p.accion === "confirmar") nuevo = k.tipo === "recibido" ? "acreditado" : "debitado";
    else if (p.accion === "rechazar") nuevo = "rechazado";
    else nuevo = "anulado";

    if ((p.accion === "rechazar" || p.accion === "anular") && (p.motivo ?? "").trim().length < 5) {
      throw new CuentasError(400, "Indicá el motivo (mínimo 5 caracteres).");
    }

    await client.query(
      `UPDATE ${tK} SET estado=$2, updated_at=now(),
              confirmado_at = CASE WHEN $2='depositado' THEN confirmado_at ELSE now() END,
              confirmado_por = CASE WHEN $2='depositado' THEN confirmado_por ELSE $3 END,
              fecha_deposito = CASE WHEN $2='depositado' THEN COALESCE($5::date, (now() AT TIME ZONE 'America/Asuncion')::date) ELSE fecha_deposito END,
              fecha_acreditacion = CASE WHEN $2 IN ('acreditado','debitado') THEN COALESCE($5::date, (now() AT TIME ZONE 'America/Asuncion')::date) ELSE fecha_acreditacion END,
              observaciones = CASE WHEN $4::text IS NULL THEN observaciones ELSE COALESCE(observaciones || ' | ', '') || $4::text END
        WHERE id=$1::uuid`,
      [p.chequeId, nuevo, p.usuarioNombre ?? null, p.accion === "confirmar" || p.accion === "depositar" ? null : (p.motivo ?? "").trim(), p.fecha || null]
    );
    await client.query(
      `INSERT INTO ${tH} (empresa_id, cheque_id, estado_anterior, estado_nuevo, motivo, usuario_nombre)
       VALUES ($1::uuid,$2::uuid,$6,$3,$4,$5)`,
      [p.empresaId, p.chequeId, nuevo, p.accion === "confirmar" || p.accion === "depositar" ? null : (p.motivo ?? "").trim(), p.usuarioNombre ?? null, String(k.estado)]
    );
    await client.query("COMMIT");

    if (p.accion === "confirmar") {
      try {
        await sincronizarMovimientoOrigen({
          schemaRaw: p.schemaRaw, empresaId: p.empresaId, origen: "cheque", origenId: p.chequeId,
          usuarioNombre: p.usuarioNombre,
          deseado: {
            fecha: p.fecha || null,
            cuentaId: String(k.cuenta_id),
            tipo: k.tipo === "recibido" ? "ingreso" : "egreso",
            monto: num(k.monto),
            concepto: `Cheque ${k.tipo === "recibido" ? "recibido" : "emitido"} N° ${k.numero} (${k.banco})`,
            referencia: k.referencia ?? null,
            sucursalId: k.sucursal_id ? String(k.sucursal_id) : null,
          },
        });
      } catch (e) {
        // Vuelve a pendiente para que no quede "confirmado" sin movimiento.
        await pool().query(`UPDATE ${tK} SET estado=$2, confirmado_at=NULL, confirmado_por=NULL, fecha_acreditacion=NULL WHERE id=$1::uuid`, [p.chequeId, String(k.estado)]).catch(() => null);
        await pool().query(`DELETE FROM ${tH} WHERE cheque_id=$1::uuid AND estado_nuevo=$2 AND id = (SELECT id FROM ${tH} WHERE cheque_id=$1::uuid ORDER BY created_at DESC LIMIT 1)`, [p.chequeId, nuevo]).catch(() => null);
        throw e;
      }
    }
    return { estado: nuevo };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => null);
    throw e;
  } finally {
    client.release();
  }
}

export async function historialCheque(schemaRaw: string, empresaId: string, chequeId: string) {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tH = quoteSchemaTable(schema, "cheques_historial");
  const { rows } = await pool().query(
    `SELECT estado_anterior, estado_nuevo, motivo, usuario_nombre, created_at FROM ${tH}
      WHERE empresa_id=$1::uuid AND cheque_id=$2::uuid ORDER BY created_at`,
    [empresaId, chequeId]
  );
  return rows.map((r) => ({
    estado_anterior: r.estado_anterior ?? null,
    estado_nuevo: String(r.estado_nuevo),
    motivo: r.motivo ?? null,
    usuario_nombre: r.usuario_nombre ?? null,
    fecha: new Date(r.created_at as string).toISOString(),
  }));
}
