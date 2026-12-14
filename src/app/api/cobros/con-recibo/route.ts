import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import { exigirCuentaSiCorresponde, CuentasError } from "@/lib/cuentas/server/cuentas-pg";
import {
  cobrarConRecibo,
  cuentasPendientesDeCliente,
  ncDisponiblesDeCliente,
  CobroReciboError,
} from "@/lib/recibos/server/cobro-con-recibo-pg";

function respError(err: unknown): NextResponse {
  const rSuc = respuestaSucursalNoAsignada(err);
  if (rSuc) return rSuc as NextResponse;
  if (err instanceof CuentasError) {
    return NextResponse.json(errorResponse(err.message), { status: err.status });
  }
  if (err instanceof CobroReciboError) {
    return NextResponse.json(errorResponse(err.message), { status: err.status });
  }
  console.error("[/api/cobros/con-recibo]", err instanceof Error ? err.message : err);
  return NextResponse.json(errorResponse("No se pudo registrar el cobro."), { status: 500 });
}

/** GET ?cliente_id=... — cuentas pendientes del cliente para armar el cobro. */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const clienteId = new URL(request.url).searchParams.get("cliente_id") ?? "";
    if (!clienteId) return NextResponse.json(errorResponse("Falta el cliente."), { status: 400 });

    const schema = await fetchDataSchemaForEmpresaId(ctx.auth.empresa_id);
    const [cuentas, nc_disponibles] = await Promise.all([
      cuentasPendientesDeCliente({
        schemaRaw: schema,
        empresaId: ctx.auth.empresa_id,
        sucursalId: exigirSucursal(ctx.auth.sucursal_id),
        clienteId,
      }),
      ncDisponiblesDeCliente({
        schemaRaw: schema,
        empresaId: ctx.auth.empresa_id,
        clienteId,
      }),
    ]);
    return NextResponse.json(successResponse({ cuentas, nc_disponibles }));
  } catch (err) {
    return respError(err);
  }
}

/**
 * POST — registra el cobro repartido entre varias facturas y emite UN recibo.
 * Todo en una transacción: o se registra todo, o no se registra nada.
 */
export async function POST(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const clienteId = typeof body.cliente_id === "string" ? body.cliente_id : "";
    if (!clienteId) return NextResponse.json(errorResponse("Falta el cliente."), { status: 400 });

    const aplicRaw = Array.isArray(body.aplicaciones) ? body.aplicaciones : [];
    const aplicaciones = aplicRaw
      .map((a) => {
        const o = a as { cuenta_por_cobrar_id?: unknown; importe?: unknown };
        return {
          cuenta_por_cobrar_id: typeof o.cuenta_por_cobrar_id === "string" ? o.cuenta_por_cobrar_id : "",
          importe: Number(o.importe) || 0,
        };
      })
      .filter((a) => a.cuenta_por_cobrar_id && a.importe > 0);

    const ncAplicRaw = Array.isArray(body.nc_aplicaciones) ? body.nc_aplicaciones : [];
    const nc_aplicaciones = ncAplicRaw
      .map((a) => {
        const o = a as {
          nota_credito_id?: unknown;
          cuenta_por_cobrar_destino_id?: unknown;
          importe_aplicado?: unknown;
        };
        return {
          nota_credito_id: typeof o.nota_credito_id === "string" ? o.nota_credito_id : "",
          cuenta_por_cobrar_destino_id:
            typeof o.cuenta_por_cobrar_destino_id === "string" ? o.cuenta_por_cobrar_destino_id : "",
          importe_aplicado: Number(o.importe_aplicado) || 0,
        };
      })
      .filter(
        (a) =>
          a.nota_credito_id &&
          a.cuenta_por_cobrar_destino_id &&
          a.importe_aplicado > 0
      );

    // Debe haber al menos una aplicación: efectivo en una factura, o una NC.
    if (aplicaciones.length === 0 && nc_aplicaciones.length === 0) {
      return NextResponse.json(
        errorResponse("Indicá al menos una factura con importe, o aplicá una nota de crédito."),
        { status: 400 }
      );
    }

    const schema = await fetchDataSchemaForEmpresaId(ctx.auth.empresa_id);
    // Cobros por transferencia / tarjeta / cheque: hay que elegir la cuenta donde se acredita.
    const cuentaId = typeof body.cuenta_id === "string" && body.cuenta_id.trim() ? body.cuenta_id.trim() : null;
    const metodoBody = typeof body.metodo_pago === "string" ? body.metodo_pago : "efectivo";
    const rr = (body.retencion_iva ?? null) as Record<string, unknown> | null;
    const retencion_iva =
      rr && Number(rr.monto) > 0
        ? {
            numero_comprobante: typeof rr.numero_comprobante === "string" ? rr.numero_comprobante : "",
            fecha: typeof rr.fecha === "string" ? rr.fecha : "",
            monto: Number(rr.monto) || 0,
            porcentaje: rr.porcentaje != null && Number(rr.porcentaje) > 0 ? Number(rr.porcentaje) : null,
          }
        : null;
    const efectivoNeto =
      aplicaciones.reduce((s, a) => s + a.importe, 0) - (retencion_iva?.monto ?? 0);
    if (metodoBody !== "efectivo" && aplicaciones.length > 0 && efectivoNeto > 0.001) {
      await exigirCuentaSiCorresponde(schema, ctx.auth.empresa_id, cuentaId, "donde se acredita el cobro");
    }
    const out = await cobrarConRecibo({
      cuentaId,
      schemaRaw: schema,
      empresaId: ctx.auth.empresa_id,
      sucursalId: exigirSucursal(ctx.auth.sucursal_id),
      clienteId,
      aplicaciones,
      nc_aplicaciones,
      retencion_iva,
      metodo_pago: typeof body.metodo_pago === "string" ? body.metodo_pago : null,
      entidad_bancaria_id: typeof body.entidad_bancaria_id === "string" ? body.entidad_bancaria_id : null,
      referencia: typeof body.referencia === "string" ? body.referencia : null,
      observaciones: typeof body.observaciones === "string" ? body.observaciones : null,
      fecha_pago: typeof body.fecha_pago === "string" ? body.fecha_pago : null,
      cheque_numero: typeof body.cheque_numero === "string" ? body.cheque_numero : null,
      cheque_fecha_cobro: typeof body.cheque_fecha_cobro === "string" ? body.cheque_fecha_cobro : null,
      usuarioId: ctx.auth.usuarioCatalogId ?? null,
      usuarioNombre: ctx.auth.user?.email ?? null,
    });
    return NextResponse.json(successResponse(out));
  } catch (err) {
    return respError(err);
  }
}
