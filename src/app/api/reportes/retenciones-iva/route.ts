import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";

/** GET ?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&cliente=texto — retenciones de IVA recibidas. */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const pool = getChatPostgresPool();
    if (!pool) return NextResponse.json(errorResponse("Base no disponible."), { status: 500 });
    const sp = new URL(request.url).searchParams;
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(sp.get("desde") ?? "") ? sp.get("desde") : null;
    const hasta = /^\d{4}-\d{2}-\d{2}$/.test(sp.get("hasta") ?? "") ? sp.get("hasta") : null;
    const cliente = (sp.get("cliente") ?? "").trim();

    const schema = assertAllowedChatDataSchema(await fetchDataSchemaForEmpresaId(ctx.auth.empresa_id));
    const tRet = quoteSchemaTable(schema, "recibos_retenciones_iva");
    const tR = quoteSchemaTable(schema, "recibos_dinero");
    const { rows } = await pool.query(
      `SELECT x.numero_comprobante, x.fecha_retencion::text AS fecha_retencion,
              r.numero_recibo, r.cliente_nombre, r.cliente_documento,
              SUM(x.monto) AS monto, COUNT(*)::int AS facturas
         FROM ${tRet} x
         JOIN ${tR} r ON r.id = x.recibo_id AND r.empresa_id = x.empresa_id
        WHERE x.empresa_id = $1::uuid AND x.anulado = false
          AND ($2::date IS NULL OR x.fecha_retencion >= $2::date)
          AND ($3::date IS NULL OR x.fecha_retencion <= $3::date)
          AND ($4 = '' OR r.cliente_nombre ILIKE '%' || $4 || '%' OR r.cliente_documento ILIKE '%' || $4 || '%')
        GROUP BY x.numero_comprobante, x.fecha_retencion, r.numero_recibo, r.cliente_nombre, r.cliente_documento
        ORDER BY x.fecha_retencion DESC, r.numero_recibo DESC
        LIMIT 1000`,
      [ctx.auth.empresa_id, desde, hasta, cliente]
    );
    return NextResponse.json(successResponse({ retenciones: rows.map((r) => ({ ...r, monto: Number(r.monto) || 0 })) }));
  } catch (err) {
    console.error("[/api/reportes/retenciones-iva]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo cargar el reporte."), { status: 500 });
  }
}
