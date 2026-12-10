import { NextRequest, NextResponse } from "next/server";
import type { UsuarioConEmpresa } from "@/lib/middleware/auth";
import type { AppSupabaseClient } from "@/lib/supabase/schema";
import { successResponse, errorResponse } from "@/lib/api/response";
import { decryptSecret } from "@/lib/sifen/security";
import { enviarLoteSifen, type RecibeLoteRespuestaParsed } from "@/lib/sifen/enviar-lote-sifen-test";
import { consultarDePorCdc } from "@/lib/sifen/consulta-de-por-cdc";
import { construirMensajeRechazoLote } from "@/lib/sifen/mensaje-rechazo-lote";
import { debeBloquearReenvioPorDteAprobado } from "@/lib/sifen/guardia-reenvio-cdc";
import { facturaElectronicaYaAprobada, MSG_DOC_APROBADO } from "@/lib/sifen/aprobado-guard";
import { downloadSifenObject, SIFEN_STORAGE_BUCKET } from "@/lib/sifen/sifen-storage";
import { downloadSifenCertificadoObject } from "@/lib/sifen/sifen-certificados-storage";
import { toFacturaElectronicaDto } from "@/lib/sifen/to-factura-electronica-dto";
import type { AmbienteSifen, SifenApiEnviarTestDetalle, SifenEnviarTestResponseData } from "@/lib/sifen/types";
import { isExplicitSifenTestOverrideEnabled } from "@/lib/env/allow-test-mode";

function parseAmbiente(raw: string): AmbienteSifen | null {
  if (raw === "test" || raw === "produccion") return raw;
  return null;
}

function respuestaRecibeLoteJson(r: RecibeLoteRespuestaParsed): Record<string, unknown> {
  return {
    dCodRes: r.dCodRes,
    dMsgRes: r.dMsgRes,
    dProtConsLote: r.dProtConsLote,
    dFecProc: r.dFecProc,
    dTpoProces: r.dTpoProces,
    loteRecibido: r.loteRecibido,
    loteNoEncolado: r.loteNoEncolado,
    httpStatus: r.httpStatus,
    cuerpoSoapCrudo: r.cuerpoSoapCrudo,
  };
}

export type HandleSifenEnviarPostOptions = {
  /** Si true, solo permite `empresa_sifen_config.ambiente === "test"` (compat. `/sifen/enviar-test`). */
  soloAmbienteTest: boolean;
};

/**
 * POST recibe-lote según ambiente en BD (test | producción), salvo `soloAmbienteTest`.
 *
 * El cliente Supabase se recibe por parámetro para que la ruta decida si va por
 * PostgREST (legacy `zentra_erp`) o por el PG shim (tenants `erp_*` no expuestos).
 * Antes este handler hacía `createServiceRoleClientForEmpresa` adentro, lo que
 * dejaba a tenants `erp_*` con `PGRST106 Invalid schema`.
 */
export async function handleSifenEnviarPost(
  request: NextRequest,
  params: Promise<{ id: string }>,
  auth: UsuarioConEmpresa,
  supabase: AppSupabaseClient,
  options: HandleSifenEnviarPostOptions
): Promise<NextResponse> {
  const debugSoap = request.nextUrl.searchParams.get("debug") === "1";
  const { id: facturaId } = await params;
  if (!facturaId?.trim()) {
    return NextResponse.json(errorResponse("id de factura es obligatorio"), { status: 400 });
  }
  const fid = facturaId.trim();

  const { data: feRow, error: errFe } = await supabase
    .from("factura_electronica")
    .select(
      "id, factura_id, estado_sifen, cdc, sifen_aprobado_at, xml_firmado_path, error, sifen_d_prot_cons_lote, sifen_ultima_respuesta_recibe_lote, sifen_ultima_respuesta_consulta_lote"
    )
    .eq("factura_id", fid)
    .eq("empresa_id", auth.empresa_id)
    .maybeSingle();

  if (errFe) {
    return NextResponse.json(errorResponse(errFe.message), { status: 400 });
  }
  if (!feRow) {
    return NextResponse.json(errorResponse("No existe registro electrónico para esta factura."), {
      status: 400,
    });
  }

  // Guardia definitiva: un documento ya aprobado por SET no puede reenviarse
  // (reemitir genera un duplicado 1002). Cubre el caso en que el estado quedó en
  // rechazado/error_envio tras regenerar, pero `sifen_aprobado_at` sigue seteado.
  if (facturaElectronicaYaAprobada(feRow)) {
    return NextResponse.json(errorResponse(MSG_DOC_APROBADO), { status: 409 });
  }

  // Se permite reintentar desde "error_envio" (igual que la Nota de Crédito) si ya hay XML firmado;
  // el panel muestra "Enviar a SET" en ese estado.
  const estadoOrigen = String(feRow.estado_sifen);
  if (estadoOrigen !== "firmado" && estadoOrigen !== "error_envio") {
    return NextResponse.json(
      errorResponse(
        `Solo se puede enviar a SET con estado "firmado" (o reintento desde "error_envio"). Estado actual: "${feRow.estado_sifen}".`
      ),
      { status: 409 }
    );
  }

  const signedPath = feRow.xml_firmado_path == null ? "" : String(feRow.xml_firmado_path).trim();
  if (!signedPath) {
    return NextResponse.json(
      errorResponse("No hay XML firmado (xml_firmado_path vacío). Ejecute primero POST .../sifen/firmar."),
      { status: 400 }
    );
  }

  const { data: cfg, error: errCfg } = await supabase
    .from("empresa_sifen_config")
    .select("ambiente, activo, certificado_path, certificado_password_encrypted")
    .eq("empresa_id", auth.empresa_id)
    .maybeSingle();

  if (errCfg) {
    return NextResponse.json(errorResponse(errCfg.message), { status: 400 });
  }
  if (!cfg) {
    return NextResponse.json(errorResponse("No hay configuración SIFEN para esta empresa."), {
      status: 400,
    });
  }

  const ambiente = parseAmbiente(String(cfg.ambiente ?? ""));
  if (!ambiente) {
    return NextResponse.json(errorResponse('Ambiente SIFEN inválido en configuración (use "test" o "produccion").'), {
      status: 400,
    });
  }

  if (options.soloAmbienteTest && ambiente !== "test" && !isExplicitSifenTestOverrideEnabled()) {
    return NextResponse.json(
      errorResponse(
        'Este endpoint solo opera con configuración SIFEN en ambiente "test", o bien con ALLOW_TEST_MODE=true en el servidor (SOAP a SET TEST). Use POST .../sifen/enviar para producción real.'
      ),
      { status: 400 }
    );
  }

  const ambienteSoap: AmbienteSifen = options.soloAmbienteTest ? "test" : ambiente;

  if (!cfg.activo) {
    return NextResponse.json(
      errorResponse("La configuración SIFEN está inactiva. Actívela antes de enviar."),
      { status: 400 }
    );
  }

  const certPath = cfg.certificado_path == null ? "" : String(cfg.certificado_path).trim();
  if (!certPath) {
    return NextResponse.json(
      errorResponse("No hay certificado en storage. Suba el .p12 en configuración SIFEN."),
      { status: 400 }
    );
  }

  const encPwd = cfg.certificado_password_encrypted;
  if (encPwd == null || String(encPwd).trim() === "") {
    return NextResponse.json(
      errorResponse("Falta la contraseña del certificado cifrada en configuración SIFEN."),
      { status: 400 }
    );
  }

  let p12Password: string;
  try {
    p12Password = decryptSecret(String(encPwd));
  } catch (e) {
    const m = e instanceof Error ? e.message : "Error al descifrar la contraseña del certificado";
    return NextResponse.json(errorResponse(m), { status: 500 });
  }

  const xmlDl = await downloadSifenObject(supabase, signedPath);
  if (!xmlDl.ok) {
    return NextResponse.json(
      errorResponse(`No se pudo descargar el XML firmado: ${xmlDl.message}`),
      { status: 500 }
    );
  }

  const p12Dl = await downloadSifenCertificadoObject(supabase, certPath);
  if (!p12Dl.ok) {
    return NextResponse.json(
      errorResponse(`No se pudo descargar el certificado .p12: ${p12Dl.message}`),
      { status: 500 }
    );
  }

  // Guardia anti-duplicación: antes de enviar, preguntar a SET por el CDC (siConsDE).
  // Si SET ya tiene el DE APROBADO, NO reenviar (duplicaría el DTE o rebotaría por
  // CDC duplicado). Si la consulta falla (red/SET caído), no bloqueamos el flujo.
  const cdcActual = String(feRow.cdc ?? "").replace(/\D/g, "");
  if (cdcActual.length === 44) {
    try {
      const chkCdc = await consultarDePorCdc({
        ambiente: ambienteSoap,
        cdc: cdcActual,
        certificadoP12: p12Dl.data,
        certificadoPassword: p12Password,
      });
      if (debeBloquearReenvioPorDteAprobado(chkCdc)) {
        const updateAprobado: Record<string, unknown> = { estado_sifen: "aprobado", error: null };
        if (feRow.sifen_aprobado_at == null) {
          updateAprobado.sifen_aprobado_at = new Date().toISOString();
        }
        await supabase
          .from("factura_electronica")
          .update(updateAprobado)
          .eq("id", feRow.id)
          .eq("empresa_id", auth.empresa_id);
        return NextResponse.json(
          errorResponse(
            `SET ya tiene este documento APROBADO${chkCdc.dProtAut ? ` (protocolo ${chkCdc.dProtAut})` : ""}. ` +
              `No se reenvía para evitar duplicar el DTE. El estado se actualizó a "aprobado"; refrescá la vista.`
          ),
          { status: 409 }
        );
      }
    } catch {
      /* Consulta anti-duplicación fallida (red/SET): continuar con el envío normal. */
    }
  }

  // Toma atómica: solo UNA solicitud pasa de "firmado" a "enviado". Evita el doble
  // envío (panel + job, o dos clicks) que dejaba el lote aceptado sin consultar.
  const { data: tomada, error: errTomar } = await supabase
    .from("factura_electronica")
    .update({ estado_sifen: "enviado" })
    .eq("id", feRow.id)
    .eq("empresa_id", auth.empresa_id)
    .eq("estado_sifen", estadoOrigen)
    .select("id");
  if (errTomar) {
    return NextResponse.json(errorResponse(errTomar.message), { status: 400 });
  }
  if (!tomada || tomada.length === 0) {
    return NextResponse.json(
      errorResponse("Esta factura ya se está enviando a SET (otro envío en curso). No se envió de nuevo."),
      { status: 409 }
    );
  }
  const revertirToma = async () => {
    await supabase
      .from("factura_electronica")
      .update({ estado_sifen: estadoOrigen })
      .eq("id", feRow.id)
      .eq("empresa_id", auth.empresa_id)
      .eq("estado_sifen", "enviado");
  };

  let resp: RecibeLoteRespuestaParsed;
  try {
    resp = await enviarLoteSifen({
      xmlFirmado: xmlDl.data.toString("utf8"),
      empresaConfig: {
        ambiente: ambienteSoap,
        certificadoP12: p12Dl.data,
        certificadoPassword: p12Password,
      },
      facturaElectronicaId: String(feRow.id),
      envoltorioRloteDe: true,
    });
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    const label = ambienteSoap === "produccion" ? "SIFEN producción" : "SIFEN TEST";
    await revertirToma();
    return NextResponse.json(errorResponse(`Fallo al llamar a ${label} (recibe-lote): ${m}`), {
      status: 502,
    });
  }

  const respuestaJson = respuestaRecibeLoteJson(resp);

  const previousEstado = estadoOrigen;
  const previousError = feRow.error == null ? null : String(feRow.error);
  const previousProt = feRow.sifen_d_prot_cons_lote == null ? null : String(feRow.sifen_d_prot_cons_lote);
  const previousUltima = feRow.sifen_ultima_respuesta_recibe_lote;
  const previousConsultaLote = feRow.sifen_ultima_respuesta_consulta_lote;

  let nuevoEstado: "enviado" | "error_envio";
  let nuevoError: string | null;
  let nuevoProt: string | null;

  // Lote previo aceptado (0300) sin resultado consultado: no hay que perderlo.
  const ultPrev = (previousUltima ?? null) as Record<string, unknown> | null;
  const codPrev = String(ultPrev?.dCodRes ?? "").trim().replace(/^0+/, "");
  const loteAnteriorAceptadoSinResultado =
    previousProt != null &&
    previousProt.trim() !== "" &&
    previousConsultaLote == null &&
    (codPrev === "300" || ultPrev?.loteRecibido === true);

  const codRecibe = String(resp.dCodRes ?? "").trim();
  const codSinCerosIni = codRecibe.replace(/^0+/, "") || "";
  const codigoEs0300 = codRecibe === "0300" || codSinCerosIni === "300";
  const protTrim = resp.dProtConsLote == null ? "" : String(resp.dProtConsLote).trim();
  const http2xx = resp.httpStatus >= 200 && resp.httpStatus < 300;
  const loteAceptadoPorSet =
    resp.loteRecibido ||
    codigoEs0300 ||
    (http2xx && protTrim.length > 0 && !resp.loteNoEncolado);

  const consultaLoteHint =
    ambienteSoap === "produccion"
      ? " — Use «Consultar lote SET» con el protocolo"
      : " — Use «Consultar lote TEST» con el protocolo";

  if (loteAceptadoPorSet) {
    nuevoEstado = "enviado";
    nuevoError = null;
    nuevoProt = resp.dProtConsLote == null ? null : String(resp.dProtConsLote).trim() || null;
  } else if (resp.loteNoEncolado && loteAnteriorAceptadoSinResultado) {
    // 0301 sobre un documento que ya tenía un lote aceptado: se conserva ese lote.
    nuevoEstado = "enviado";
    nuevoError = null;
    nuevoProt = previousProt;
  } else if (resp.loteNoEncolado) {
    nuevoEstado = "error_envio";
    nuevoProt = protTrim.length > 0 ? protTrim : null;
    // El detalle por-DE sale de la respuesta REAL del lote (gResProc dentro del
    // SOAP de recibe-lote), nunca del servicio síncrono. El 1264 síncrono ya no se
    // consulta ni se muestra: es una validación exclusiva de siRecepDE (Manual v150,
    // D101c) y no explica un rechazo del envío asíncrono.
    nuevoError = construirMensajeRechazoLote({
      dCodRes: resp.dCodRes,
      dMsgRes: resp.dMsgRes,
      cuerpoSoapCrudo: resp.cuerpoSoapCrudo,
      protocolo: nuevoProt,
      consultaLoteHint,
    });
  } else {
    nuevoEstado = "error_envio";
    const code = resp.dCodRes?.trim() ?? "";
    nuevoError =
      [resp.dMsgRes, code ? `Código ${code}` : null, `HTTP ${resp.httpStatus}`]
        .filter(Boolean)
        .join(" — ") || "Respuesta inesperada de recibe-lote.";
    nuevoProt = protTrim.length > 0 ? protTrim : null;
  }

  const { data: updatedRow, error: errUpdate } = await supabase
    .from("factura_electronica")
    .update({
      estado_sifen: nuevoEstado,
      error: nuevoError,
      sifen_d_prot_cons_lote: nuevoProt,
      sifen_ultima_respuesta_recibe_lote: respuestaJson,
      sifen_ultima_respuesta_consulta_lote: null,
    })
    .eq("id", feRow.id)
    .eq("empresa_id", auth.empresa_id)
    .select()
    .single();

  if (errUpdate || !updatedRow) {
    await revertirToma();
    return NextResponse.json(
      errorResponse(errUpdate?.message ?? "No se pudo actualizar factura_electronica."),
      { status: 500 }
    );
  }

  const detalle: SifenApiEnviarTestDetalle = {
    origen: options.soloAmbienteTest ? "api_enviar_test" : "api_enviar",
    factura_id: fid,
    xml_firmado_path: signedPath,
    dCodRes: resp.dCodRes,
    dMsgRes: resp.dMsgRes,
    dProtConsLote: resp.dProtConsLote,
    httpStatus: resp.httpStatus,
    loteRecibido: resp.loteRecibido,
    loteNoEncolado: resp.loteNoEncolado,
  };

  const { error: errEvento } = await supabase.from("factura_electronica_evento").insert({
    empresa_id: auth.empresa_id,
    factura_electronica_id: feRow.id,
    tipo: "envio",
    detalle,
  });

  if (errEvento) {
    await supabase
      .from("factura_electronica")
      .update({
        estado_sifen: previousEstado,
        error: previousError,
        sifen_d_prot_cons_lote: previousProt,
        sifen_ultima_respuesta_recibe_lote: previousUltima,
        sifen_ultima_respuesta_consulta_lote: previousConsultaLote,
      })
      .eq("id", feRow.id)
      .eq("empresa_id", auth.empresa_id);
    return NextResponse.json(
      errorResponse(`No se pudo registrar el evento; se revirtió el estado: ${errEvento.message}`),
      { status: 500 }
    );
  }

  const dto = toFacturaElectronicaDto(updatedRow as Record<string, unknown>);
  const data: SifenEnviarTestResponseData = {
    factura_electronica: dto,
    storage_bucket: SIFEN_STORAGE_BUCKET,
    recibe_lote: {
      dCodRes: resp.dCodRes,
      dMsgRes: resp.dMsgRes,
      dProtConsLote: resp.dProtConsLote,
      dFecProc: resp.dFecProc,
      dTpoProces: resp.dTpoProces,
      httpStatus: resp.httpStatus,
      loteRecibido: resp.loteRecibido,
      loteNoEncolado: resp.loteNoEncolado,
    },
  };
  if (debugSoap) {
    data.cuerpo_soap = resp.cuerpoSoapCrudo;
    data.solicitud_https = resp.solicitudHttps;
  }

  return NextResponse.json(successResponse(data));
}
