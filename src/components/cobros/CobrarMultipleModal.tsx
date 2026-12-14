"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Search, X } from "lucide-react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import CuentaSelect, { useCuentasActivas } from "@/components/cuentas/CuentaSelect";

/**
 * Modal para registrar un cobro que abarca VARIAS facturas de un mismo cliente
 * y emite UN unico recibo (REC-XXXXXX). Todo transaccional en el server via
 * POST /api/cobros/con-recibo.
 *
 * Flujo:
 *   1. Elegir cliente (autocompletar por nombre/RUC).
 *   2. Se cargan las cuentas por cobrar pendientes (GET /api/cobros/con-recibo).
 *   3. El operador tilda facturas y ajusta importe por cuenta (default = saldo).
 *   4. Metodo de pago + banco/tarjeta + referencia (mismos campos que el cobro
 *      individual).
 *   5. Confirmar -> se crean N cobros_clientes + 1 recibos_dinero, y se abre
 *      el PDF del recibo en una pestaña nueva.
 */

type Entidad = { id: string; codigo: string | null; nombre: string; tipo: string | null };

type ClienteHit = {
  id: string;
  display: string;
  ruc: string | null;
};

type Cuenta = {
  id: string;
  numero: string;
  fecha_vencimiento: string | null;
  total: number;
  saldo: number;
};

type Seleccion = {
  checked: boolean;
  importe: string; // texto libre para no fastidiar el input
};

type NcDisponible = {
  id: string;
  monto: number;
  saldo_disponible: number;
  factura_origen_numero: string | null;
  motivo: string | null;
};

type NcSel = {
  checked: boolean;
  importe: string;
  cuenta_por_cobrar_destino_id: string; // qué CxC del cliente recibe el descuento
};

const METODOS = ["efectivo", "transferencia", "tarjeta", "cheque", "otro"] as const;
const METODO_LABEL: Record<string, string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cheque: "Cheque",
  otro: "Otro",
};

function fmtGs(n: number) {
  const r = Math.round(Number(n) || 0);
  return "Gs. " + (r < 0 ? "-" : "") + String(Math.abs(r)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}
function fmtFecha(iso: string | null): string {
  if (!iso) return "—";
  const s = String(iso).slice(0, 10);
  const [y, m, d] = s.split("-");
  return d && m && y ? `${d}/${m}/${y}` : s;
}
function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}
/** Formatea un string numerico como '3.445.500' (miles con punto, sin decimales). */
function fmtMiles(v: string): string {
  const soloDigitos = String(v ?? "").replace(/\D/g, "");
  if (!soloDigitos) return "";
  return soloDigitos.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}
/** Extrae solo digitos del input (permite escribir con o sin puntos). */
function stripMiles(v: string): string {
  return String(v ?? "").replace(/\D/g, "");
}

export function CobrarMultipleModal({
  open,
  onClose,
  onExito,
  clienteInicial,
}: {
  open: boolean;
  onClose: () => void;
  onExito: () => void | Promise<void>;
  /** Si el operador arranca desde una fila del listado, precargamos el cliente. */
  clienteInicial?: { id: string; display: string; ruc?: string | null } | null;
}) {
  // Cliente
  const [clienteSel, setClienteSel] = useState<ClienteHit | null>(null);
  const [busquedaCli, setBusquedaCli] = useState("");
  const [clientesHits, setClientesHits] = useState<ClienteHit[]>([]);
  const [buscandoCli, setBuscandoCli] = useState(false);

  // Cuentas pendientes del cliente
  const [cuentas, setCuentas] = useState<Cuenta[]>([]);
  const [cargandoCuentas, setCargandoCuentas] = useState(false);
  const [sel, setSel] = useState<Record<string, Seleccion>>({});

  // NCs del cliente aplicables al cobro (linea negativa)
  const [ncDisp, setNcDisp] = useState<NcDisponible[]>([]);
  const [ncSel, setNcSel] = useState<Record<string, NcSel>>({});

  // Pago
  const [metodo, setMetodo] = useState<(typeof METODOS)[number]>("efectivo");
  const [entidades, setEntidades] = useState<Entidad[]>([]);
  const [entidadId, setEntidadId] = useState("");
  const [referencia, setReferencia] = useState("");
  const [titular, setTitular] = useState("");
  const [observaciones, setObservaciones] = useState("");
  // Datos específicos del cheque: su fecha de cobro es independiente de la
  // fecha del cobro / recibo (puede estar diferido).
  const [chequeNumero, setChequeNumero] = useState("");
  const [chequeFechaCobro, setChequeFechaCobro] = useState("");
  const [cuentaCobroId, setCuentaCobroId] = useState("");
  const { cuentas: cuentasBanco } = useCuentasActivas();
  /** Fecha real del pago. Default = hoy. El operador la ajusta cuando registra
   *  un cobro que llego dias antes — asi el recibo lleva la fecha del pago
   *  real (fiscalmente / contablemente lo que corresponde), no la de carga. */
  const [fechaPago, setFechaPago] = useState<string>(() => new Date().toISOString().slice(0, 10));

  // Retención de IVA (cliente agente de retención).
  const [conRetencion, setConRetencion] = useState(false);
  const [retNumero, setRetNumero] = useState("");
  const [retFecha, setRetFecha] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [retMontoTxt, setRetMontoTxt] = useState("");
  const [retPorc, setRetPorc] = useState("");

  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset al abrir. Depende SOLO de open + cliente inicial id, para no dispararse
  // en cada render del padre.
  const cliInicialId = clienteInicial?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setError(null);
    setMetodo("efectivo");
    setEntidadId("");
    setReferencia("");
    setTitular("");
    setObservaciones("");
    setChequeNumero("");
    setChequeFechaCobro("");
    setConRetencion(false);
    setRetNumero("");
    setRetMontoTxt("");
    setRetPorc("");
    setRetFecha(new Date().toISOString().slice(0, 10));
    setFechaPago(new Date().toISOString().slice(0, 10));
    setCuentas([]);
    setSel({});
    setClientesHits([]);
    setBusquedaCli("");
    if (clienteInicial) {
      setClienteSel({
        id: clienteInicial.id,
        display: clienteInicial.display,
        ruc: clienteInicial.ruc ?? null,
      });
    } else {
      setClienteSel(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cliInicialId]);

  // Entidades bancarias (para transferencia/tarjeta).
  useEffect(() => {
    if (!open) return;
    fetchWithSupabaseSession("/api/entidades-bancarias", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (j?.success && Array.isArray(j.data?.entidades)) {
          setEntidades(j.data.entidades as Entidad[]);
        }
      })
      .catch(() => {});
  }, [open]);

  // Buscador de clientes (debounce liviano).
  useEffect(() => {
    if (!open) return;
    if (clienteSel) return; // ya elegido: no busca
    const q = busquedaCli.trim();
    if (q.length < 2) {
      setClientesHits([]);
      return;
    }
    let cancel = false;
    setBuscandoCli(true);
    const t = window.setTimeout(async () => {
      try {
        const res = await fetchWithSupabaseSession(
          `/api/clientes?limit=15&q=${encodeURIComponent(q)}`,
          { cache: "no-store" }
        );
        const body = await res.json();
        if (cancel) return;
        const rows = (body?.data?.clientes ?? body?.data ?? []) as Array<Record<string, unknown>>;
        const hits: ClienteHit[] = rows.slice(0, 15).map((r) => {
          const nombre =
            (typeof r.empresa === "string" && r.empresa.trim()) ||
            (typeof r.nombre_contacto === "string" && r.nombre_contacto.trim()) ||
            (typeof r.nombre === "string" && r.nombre.trim()) ||
            "Cliente";
          const ruc = typeof r.ruc === "string" && r.ruc.trim() ? r.ruc.trim() : null;
          return { id: String(r.id ?? ""), display: nombre, ruc };
        });
        setClientesHits(hits.filter((h) => h.id));
      } catch {
        if (!cancel) setClientesHits([]);
      } finally {
        if (!cancel) setBuscandoCli(false);
      }
    }, 250);
    return () => {
      cancel = true;
      window.clearTimeout(t);
    };
  }, [busquedaCli, open, clienteSel]);

  // Cargar cuentas del cliente elegido.
  const cargarCuentas = useCallback(async (clienteId: string) => {
    setCargandoCuentas(true);
    setError(null);
    try {
      const res = await fetchWithSupabaseSession(
        `/api/cobros/con-recibo?cliente_id=${encodeURIComponent(clienteId)}`,
        { cache: "no-store" }
      );
      const body = await res.json();
      if (!res.ok || body?.success === false) {
        setError(body?.error ?? "No se pudieron cargar las cuentas del cliente.");
        setCuentas([]);
        return;
      }
      const rows = (body.data?.cuentas ?? []) as Cuenta[];
      const ncs = (body.data?.nc_disponibles ?? []) as NcDisponible[];
      setCuentas(rows);
      setNcDisp(ncs);
      // Preseleccionar todas con importe = saldo. Facil de destildar despues.
      const inicial: Record<string, Seleccion> = {};
      for (const c of rows) inicial[c.id] = { checked: true, importe: String(c.saldo) };
      setSel(inicial);
      // Las NC arrancan destildadas — el operador decide si aplicarlas.
      const ncInicial: Record<string, NcSel> = {};
      for (const nc of ncs) {
        ncInicial[nc.id] = {
          checked: false,
          importe: String(nc.saldo_disponible),
          cuenta_por_cobrar_destino_id: "",
        };
      }
      setNcSel(ncInicial);
    } catch {
      setError("Error de red al cargar cuentas.");
      setCuentas([]);
    } finally {
      setCargandoCuentas(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !clienteSel) return;
    void cargarCuentas(clienteSel.id);
  }, [open, clienteSel, cargarCuentas]);

  const totalFacturas = useMemo(() => {
    let s = 0;
    for (const c of cuentas) {
      const sl = sel[c.id];
      if (sl?.checked) s += Number(sl.importe) || 0;
    }
    return round2(s);
  }, [cuentas, sel]);

  const totalNc = useMemo(() => {
    let s = 0;
    for (const nc of ncDisp) {
      const ns = ncSel[nc.id];
      if (ns?.checked) s += Number(ns.importe) || 0;
    }
    return round2(s);
  }, [ncDisp, ncSel]);

  // El efectivo a cobrar es la suma de los importes (que ya representan el
  // efectivo real por factura). La NC se aplica aparte al saldo de la factura y
  // NO se vuelve a restar del efectivo.
  // Retención de IVA: parte del total que NO entra como dinero (ni al banco).
  const retMonto = conRetencion ? round2(Number(retMontoTxt) || 0) : 0;
  const totalCobrar = Math.max(0, round2(totalFacturas - retMonto));

  const cantidadFacturas = useMemo(
    () => cuentas.reduce((n, c) => (sel[c.id]?.checked ? n + 1 : n), 0),
    [cuentas, sel]
  );
  const cantidadNcs = useMemo(
    () => ncDisp.reduce((n, nc) => (ncSel[nc.id]?.checked ? n + 1 : n), 0),
    [ncDisp, ncSel]
  );

  // Sincroniza el importe cobrado (efectivo) de cada CxC con las NCs
  // aplicadas contra ella. Sin esto, el backend rechaza porque cobro + NC
  // suman > saldo original. Ejemplo: FAC-000249 saldo 2.192.750, NC aplica
  // 112.400 → importe cobrado se ajusta a 2.080.350. El operador puede
  // reeditarlo si quiere despues.
  useEffect(() => {
    setSel((prev) => {
      const next = { ...prev };
      let mutated = false;
      for (const c of cuentas) {
        const sl = next[c.id];
        if (!sl?.checked) continue;
        let ncSum = 0;
        for (const nc of ncDisp) {
          const ns = ncSel[nc.id];
          if (ns?.checked && ns.cuenta_por_cobrar_destino_id === c.id) {
            ncSum += Number(ns.importe) || 0;
          }
        }
        const objetivo = Math.max(0, round2(c.saldo - ncSum));
        if (String(objetivo) !== sl.importe) {
          next[c.id] = { ...sl, importe: String(objetivo) };
          mutated = true;
        }
      }
      return mutated ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ncSel, cuentas, ncDisp]);

  if (!open) return null;

  const pideBanco = metodo === "transferencia" || metodo === "tarjeta";
  const entidadesFiltradas = entidades.filter((e) => {
    if (metodo === "transferencia") return e.tipo === "banco" || e.tipo === "billetera" || e.tipo == null;
    if (metodo === "tarjeta") return e.tipo === "tarjeta" || e.tipo === "banco" || e.tipo == null;
    return true;
  });

  function actualizarSel(id: string, patch: Partial<Seleccion>) {
    setSel((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { checked: false, importe: "0" }), ...patch } }));
  }
  function ponerImporteSaldo(c: Cuenta) {
    actualizarSel(c.id, { checked: true, importe: String(c.saldo) });
  }
  function tildarTodas() {
    const next: Record<string, Seleccion> = {};
    for (const c of cuentas) next[c.id] = { checked: true, importe: String(c.saldo) };
    setSel(next);
  }
  function destildarTodas() {
    const next: Record<string, Seleccion> = {};
    for (const c of cuentas) next[c.id] = { checked: false, importe: "0" };
    setSel(next);
  }

  async function confirmar() {
    if (!clienteSel || guardando) return;
    setError(null);

    // Validaciones locales.
    const aplicaciones: Array<{ cuenta_por_cobrar_id: string; importe: number }> = [];
    for (const c of cuentas) {
      const sl = sel[c.id];
      if (!sl?.checked) continue;
      const imp = Number(sl.importe) || 0;
      if (imp < 0) {
        setError(`El importe de ${c.numero} no puede ser negativo.`);
        return;
      }
      if (imp > c.saldo + 0.001) {
        setError(`El importe de ${c.numero} (${fmtGs(imp)}) supera su saldo (${fmtGs(c.saldo)}).`);
        return;
      }
      // Importe 0 es válido cuando la factura se cubre 100% con una NC; solo se
      // agrega al cobro en efectivo si hay monto.
      if (imp > 0) aplicaciones.push({ cuenta_por_cobrar_id: c.id, importe: round2(imp) });
    }

    // Validar aplicaciones NC.
    const nc_aplicaciones: Array<{
      nota_credito_id: string;
      cuenta_por_cobrar_destino_id: string;
      importe_aplicado: number;
    }> = [];
    for (const nc of ncDisp) {
      const ns = ncSel[nc.id];
      if (!ns?.checked) continue;
      const imp = Number(ns.importe);
      if (!(imp > 0)) {
        setError(`Ingresá un importe > 0 para la NC seleccionada.`);
        return;
      }
      if (imp > nc.saldo_disponible + 0.001) {
        setError(`Importe NC (${fmtGs(imp)}) supera su saldo disponible (${fmtGs(nc.saldo_disponible)}).`);
        return;
      }
      if (!ns.cuenta_por_cobrar_destino_id) {
        setError("Elegí a qué factura se aplica cada NC seleccionada.");
        return;
      }
      // La CxC destino debe estar entre las seleccionadas del cobro.
      const cxcDest = cuentas.find((c) => c.id === ns.cuenta_por_cobrar_destino_id);
      if (!cxcDest) {
        setError("La factura destino de la NC ya no está disponible.");
        return;
      }
      // Solo se aplican NC a facturas que forman parte de ESTE cobro: si la
      // factura se destildó después de elegir la NC, no se debe aplicar a escondidas.
      if (!sel[cxcDest.id]?.checked) {
        setError(`La NC se aplicaría a ${cxcDest.numero}, que no está tildada en este cobro. Tildá esa factura o destildá la NC.`);
        return;
      }
      // Todas las NC elegidas para esa factura juntas no pueden superar su saldo.
      let ncSobreDestino = 0;
      for (const otra of ncDisp) {
        const os = ncSel[otra.id];
        if (os?.checked && os.cuenta_por_cobrar_destino_id === cxcDest.id) ncSobreDestino += Number(os.importe) || 0;
      }
      if (ncSobreDestino > cxcDest.saldo + 0.001) {
        setError(`Las notas de crédito aplicadas a ${cxcDest.numero} (${fmtGs(ncSobreDestino)}) superan su saldo (${fmtGs(cxcDest.saldo)}).`);
        return;
      }
      nc_aplicaciones.push({
        nota_credito_id: nc.id,
        cuenta_por_cobrar_destino_id: ns.cuenta_por_cobrar_destino_id,
        importe_aplicado: round2(imp),
      });
    }
    // Debe haber al menos una aplicación: efectivo en alguna factura, o una NC.
    if (aplicaciones.length === 0 && nc_aplicaciones.length === 0) {
      setError("Marcá al menos una factura con importe, o aplicá una nota de crédito.");
      return;
    }
    if (pideBanco && !entidadId) {
      setError(`Elegí ${metodo === "tarjeta" ? "la procesadora / banco" : "la entidad bancaria"}.`);
      return;
    }
    if (pideBanco && !referencia.trim()) {
      setError("Ingresá la referencia / nº de operación.");
      return;
    }
    if (metodo === "cheque" && !chequeNumero.trim()) {
      setError("Ingresá el número de cheque.");
      return;
    }
    if (metodo === "cheque" && !chequeFechaCobro) {
      setError("Ingresá la fecha de cobro del cheque.");
      return;
    }
    if (conRetencion) {
      if (!retNumero.trim()) {
        setError("Ingresá el N° del comprobante de retención.");
        return;
      }
      if (!retFecha) {
        setError("Ingresá la fecha del comprobante de retención.");
        return;
      }
      if (!(retMonto > 0)) {
        setError("Ingresá el monto de la retención de IVA.");
        return;
      }
      if (retMonto > totalFacturas + 0.001) {
        setError("La retención no puede superar el total de las facturas a cobrar.");
        return;
      }
    }
    if (metodo !== "efectivo" && aplicaciones.length > 0 && totalCobrar > 0 && cuentasBanco.length > 0 && !cuentaCobroId) {
      setError("Elegí la cuenta (banco o caja chica) donde se acredita el cobro.");
      return;
    }

    // La pestaña del PDF se abre AHORA en el gesto del usuario, para que el
    // bloqueador de pop-ups no la mate (mismo patron que generarYAbrirRecibo).
    // Sin 'noopener' — con ese flag Chrome/Firefox devuelven null y perdemos
    // la referencia para navegarla despues (queda un about:blank huerfano).
    const tab = typeof window !== "undefined" ? window.open("about:blank", "_blank") : null;
    const cerrarTab = () => { try { tab?.close(); } catch { /* ya cerrada */ } };

    setGuardando(true);
    try {
      const res = await fetchWithSupabaseSession("/api/cobros/con-recibo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cliente_id: clienteSel.id,
          aplicaciones,
          nc_aplicaciones,
          retencion_iva: conRetencion && retMonto > 0
            ? {
                numero_comprobante: retNumero.trim(),
                fecha: retFecha,
                monto: retMonto,
                porcentaje: Number(retPorc) > 0 ? Number(retPorc) : null,
              }
            : null,
          metodo_pago: metodo,
          entidad_bancaria_id: pideBanco ? (entidadId || null) : null,
          referencia: referencia.trim() || null,
          observaciones: observaciones.trim() || null,
          fecha_pago: fechaPago || null,
          cheque_numero: metodo === "cheque" ? (chequeNumero.trim() || null) : null,
          cheque_fecha_cobro: metodo === "cheque" ? (chequeFechaCobro || null) : null,
          cuenta_id: metodo !== "efectivo" ? (cuentaCobroId || null) : null,
        }),
      });
      const body = await res.json();
      if (!res.ok || body?.success === false) {
        cerrarTab();
        setError(body?.error ?? "No se pudo registrar el cobro.");
        return;
      }
      const reciboId = body?.data?.recibo_id ? String(body.data.recibo_id) : null;
      const url = reciboId ? `/api/recibos-dinero/${reciboId}/pdf?auto=1` : null;
      if (tab && !tab.closed && url) {
        tab.location.href = url;
      } else if (url) {
        try { window.open(url, "_blank"); } catch { /* bloqueado */ }
      }
      await onExito();
      onClose();
    } catch {
      cerrarTab();
      setError("Error de red al registrar el cobro.");
    } finally {
      setGuardando(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4">
      <div className="w-full sm:max-w-2xl max-h-[95vh] flex flex-col rounded-t-2xl sm:rounded-xl bg-white shadow-xl">
        <div className="border-b border-slate-200 px-5 py-4 flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Nuevo cobro múltiple</h3>
            <p className="text-xs text-gray-500">
              Cobrá varias facturas de un mismo cliente en un solo movimiento y emití un recibo (REC-…).
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="overflow-y-auto px-5 py-4 space-y-4">
          {error && (
            <div className="rounded-md bg-red-50 border border-red-200 p-2.5 text-sm text-red-700">{error}</div>
          )}

          {/* Cliente */}
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Cliente</label>
            {clienteSel ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm">
                <div>
                  <div className="font-medium text-slate-800">{clienteSel.display}</div>
                  {clienteSel.ruc ? <div className="text-xs text-slate-500 font-mono">RUC {clienteSel.ruc}</div> : null}
                </div>
                <button
                  type="button"
                  onClick={() => { setClienteSel(null); setCuentas([]); setSel({}); }}
                  className="text-xs text-[#4FAEB2] font-semibold hover:underline"
                >
                  Cambiar
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                  <input
                    type="text"
                    value={busquedaCli}
                    onChange={(e) => setBusquedaCli(e.target.value)}
                    placeholder="Buscar por nombre o RUC…"
                    className="w-full rounded-md border border-slate-300 pl-9 pr-3 py-2 text-sm"
                    autoFocus
                  />
                </div>
                {buscandoCli && (
                  <div className="text-xs text-slate-500 flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin" /> Buscando…
                  </div>
                )}
                {!buscandoCli && clientesHits.length > 0 && (
                  <div className="rounded-md border border-slate-200 divide-y divide-slate-100 max-h-56 overflow-y-auto">
                    {clientesHits.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => setClienteSel(h)}
                        className="w-full text-left px-3 py-2 text-sm hover:bg-slate-50"
                      >
                        <div className="font-medium text-slate-800">{h.display}</div>
                        {h.ruc && <div className="text-xs text-slate-500 font-mono">RUC {h.ruc}</div>}
                      </button>
                    ))}
                  </div>
                )}
                {!buscandoCli && busquedaCli.trim().length >= 2 && clientesHits.length === 0 && (
                  <div className="text-xs text-slate-500">Sin resultados.</div>
                )}
              </div>
            )}
          </div>

          {/* Cuentas del cliente */}
          {clienteSel && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="block text-xs font-medium text-gray-600">Facturas pendientes</label>
                {cuentas.length > 0 && (
                  <div className="flex items-center gap-2 text-[11px]">
                    <button type="button" onClick={tildarTodas} className="text-[#4FAEB2] font-semibold hover:underline">Tildar todas</button>
                    <span className="text-slate-300">·</span>
                    <button type="button" onClick={destildarTodas} className="text-slate-500 hover:underline">Ninguna</button>
                  </div>
                )}
              </div>
              {cargandoCuentas ? (
                <div className="rounded-md border border-slate-200 px-3 py-6 text-center text-xs text-slate-500">
                  <Loader2 className="inline h-4 w-4 animate-spin mr-1" /> Cargando cuentas…
                </div>
              ) : cuentas.length === 0 ? (
                <div className="rounded-md border border-slate-200 px-3 py-6 text-center text-xs text-slate-500">
                  Este cliente no tiene cuentas pendientes.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-md border border-slate-200">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
                      <tr>
                        <th className="py-2 px-2 text-left w-6"></th>
                        <th className="py-2 px-2 text-left">Nº</th>
                        <th className="py-2 px-2 text-left">Vence</th>
                        <th className="py-2 px-2 text-right">Saldo</th>
                        <th className="py-2 px-2 text-right">Importe a cobrar</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {cuentas.map((c) => {
                        const s = sel[c.id] ?? { checked: false, importe: "0" };
                        return (
                          <tr key={c.id} className={s.checked ? "bg-emerald-50/40" : "hover:bg-slate-50"}>
                            <td className="py-2 px-2">
                              <input
                                type="checkbox"
                                checked={s.checked}
                                onChange={(e) => actualizarSel(c.id, {
                                  checked: e.target.checked,
                                  importe: e.target.checked ? String(c.saldo) : "0",
                                })}
                              />
                            </td>
                            <td className="py-2 px-2 font-mono text-xs">{c.numero}</td>
                            <td className="py-2 px-2 text-xs text-slate-600">{fmtFecha(c.fecha_vencimiento)}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{fmtGs(c.saldo)}</td>
                            <td className="py-2 px-2 text-right">
                              <div className="inline-flex items-center gap-1">
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  value={fmtMiles(s.importe)}
                                  disabled={!s.checked}
                                  onChange={(e) => actualizarSel(c.id, { importe: stripMiles(e.target.value) })}
                                  className="w-32 rounded border border-slate-300 px-2 py-1 text-right text-sm font-mono disabled:bg-slate-100 disabled:text-slate-400"
                                />
                                <button
                                  type="button"
                                  onClick={() => ponerImporteSaldo(c)}
                                  className="text-[10px] text-[#4FAEB2] font-semibold hover:underline"
                                  title="Poner saldo total"
                                >
                                  Max
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-slate-50 border-t border-slate-200">
                        <td colSpan={3} className="py-2 px-2 text-xs text-slate-600">
                          {cantidadFacturas} factura{cantidadFacturas === 1 ? "" : "s"} seleccionada{cantidadFacturas === 1 ? "" : "s"}
                        </td>
                        <td className="py-2 px-2 text-right text-xs text-slate-500">Subtotal facturas</td>
                        <td className="py-2 px-2 text-right font-semibold text-sm text-slate-700 tabular-nums">{fmtGs(totalFacturas)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Notas de credito disponibles del cliente */}
          {clienteSel && ncDisp.length > 0 && (
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-2">
                Notas de crédito disponibles ({ncDisp.length})
              </label>
              <div className="overflow-x-auto rounded-md border border-amber-200 bg-amber-50/40">
                <table className="w-full text-sm">
                  <thead className="bg-amber-100/60 text-[11px] uppercase text-amber-900">
                    <tr>
                      <th className="py-2 px-2 text-left w-6"></th>
                      <th className="py-2 px-2 text-left">Origen</th>
                      <th className="py-2 px-2 text-right">Disponible</th>
                      <th className="py-2 px-2 text-right">Importe a aplicar</th>
                      <th className="py-2 px-2 text-left">Aplicar a</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-amber-100">
                    {ncDisp.map((nc) => {
                      const s = ncSel[nc.id] ?? { checked: false, importe: "0", cuenta_por_cobrar_destino_id: "" };
                      const cuentasSeleccionadas = cuentas.filter((c) => sel[c.id]?.checked);
                      return (
                        <tr key={nc.id} className={s.checked ? "bg-amber-50" : "hover:bg-amber-50/50"}>
                          <td className="py-2 px-2">
                            <input
                              type="checkbox"
                              checked={s.checked}
                              onChange={(e) => setNcSel((prev) => ({
                                ...prev,
                                [nc.id]: {
                                  ...s,
                                  checked: e.target.checked,
                                  importe: e.target.checked ? String(nc.saldo_disponible) : "0",
                                  cuenta_por_cobrar_destino_id: e.target.checked
                                    ? (s.cuenta_por_cobrar_destino_id ||
                                       // Solo se propone la factura de origen de la NC (si está tildada);
                                       // si no, el operador elige: nunca se asigna a otra factura por defecto.
                                       cuentas.find((c) => sel[c.id]?.checked && !!nc.factura_origen_numero && c.numero === nc.factura_origen_numero)?.id ||
                                       "")
                                    : "",
                                },
                              }))}
                            />
                          </td>
                          <td className="py-2 px-2 text-xs text-slate-700">
                            {nc.factura_origen_numero ? (
                              <>NC de <span className="font-mono">{nc.factura_origen_numero}</span></>
                            ) : (
                              <>NC · <span className="font-mono text-slate-500">{nc.id.slice(0, 8)}</span></>
                            )}
                            {nc.motivo ? <div className="text-[10px] text-slate-500 truncate max-w-[180px]" title={nc.motivo}>{nc.motivo}</div> : null}
                          </td>
                          <td className="py-2 px-2 text-right tabular-nums text-amber-900">−{fmtGs(nc.saldo_disponible)}</td>
                          <td className="py-2 px-2 text-right">
                            <input
                              type="text"
                              inputMode="numeric"
                              value={fmtMiles(s.importe)}
                              disabled={!s.checked}
                              onChange={(e) => setNcSel((prev) => ({
                                ...prev,
                                [nc.id]: { ...s, importe: stripMiles(e.target.value) },
                              }))}
                              className="w-28 rounded border border-slate-300 px-2 py-1 text-right text-sm font-mono disabled:bg-slate-100 disabled:text-slate-400"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <select
                              disabled={!s.checked}
                              value={s.cuenta_por_cobrar_destino_id}
                              onChange={(e) => setNcSel((prev) => ({
                                ...prev,
                                [nc.id]: { ...s, cuenta_por_cobrar_destino_id: e.target.value },
                              }))}
                              className="w-40 rounded border border-slate-300 px-2 py-1 text-xs bg-white disabled:bg-slate-100 disabled:text-slate-400"
                            >
                              <option value="">— Elegí factura —</option>
                              {cuentasSeleccionadas.map((c) => (
                                <option key={c.id} value={c.id}>{c.numero}</option>
                              ))}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-amber-100/40 border-t border-amber-200">
                      <td colSpan={3} className="py-2 px-2 text-xs text-amber-900">
                        {cantidadNcs} NC seleccionada{cantidadNcs === 1 ? "" : "s"}
                      </td>
                      <td className="py-2 px-2 text-right text-xs text-amber-800">Subtotal NC</td>
                      <td className="py-2 px-2 text-right font-semibold text-sm text-amber-900 tabular-nums">−{fmtGs(totalNc)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <p className="mt-1 text-[10px] text-slate-500">
                Las NC se aplican al saldo de la factura; no se restan del efectivo. Solo aparecen las facturas TILDADAS arriba como destino posible.
              </p>
            </div>
          )}

          {/* Retención de IVA */}
          {clienteSel && cuentas.length > 0 && (
            <div className="rounded-md border border-indigo-200 bg-indigo-50/40 px-4 py-3 space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium text-indigo-900">
                <input
                  type="checkbox"
                  checked={conRetencion}
                  onChange={(e) => setConRetencion(e.target.checked)}
                />
                Retención IVA
              </label>
              {conRetencion && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">N° comprobante de retención *</label>
                    <input
                      value={retNumero}
                      onChange={(e) => setRetNumero(e.target.value)}
                      placeholder="Ej. 001-001-0000123"
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Fecha de la retención *</label>
                    <input
                      type="date"
                      value={retFecha}
                      onChange={(e) => setRetFecha(e.target.value)}
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Monto retenido (Gs.) *</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={fmtMiles(retMontoTxt)}
                      onChange={(e) => setRetMontoTxt(stripMiles(e.target.value))}
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-right font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">% sobre el IVA (opcional)</label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={retPorc}
                      onChange={(e) => {
                        const v = e.target.value.replace(/[^\d.]/g, "");
                        setRetPorc(v);
                        // IVA incluido en las facturas (10%) = total / 11.
                        const pct = Number(v);
                        if (pct > 0) setRetMontoTxt(String(Math.round((totalFacturas / 11) * (pct / 100))));
                      }}
                      placeholder="Ej. 30 o 100"
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                    <p className="mt-1 text-[10px] text-slate-400">Calcula el monto sobre el IVA 10% de las facturas; podés corregirlo.</p>
                  </div>
                </div>
              )}
              <p className="text-[10px] text-slate-500">
                La retención salda la factura pero no entra al banco: solo se acredita lo cobrado por transferencia o cheque.
              </p>
            </div>
          )}

          {/* Resumen: total facturas − NC = cobrado + retención */}
          {clienteSel && cuentas.length > 0 && (totalNc > 0 || cantidadFacturas > 0) && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-4 py-3 space-y-1">
              {retMonto > 0 && (
                <>
                  <div className="flex items-center justify-between text-xs text-emerald-900">
                    <span>Total del recibo (facturas − NC)</span>
                    <span className="tabular-nums">{fmtGs(totalFacturas)}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-emerald-900">
                    <span>Retención IVA</span>
                    <span className="tabular-nums">−{fmtGs(retMonto)}</span>
                  </div>
                </>
              )}
              <div className="flex items-center justify-between">
                <span className="text-xs uppercase tracking-wide font-semibold text-emerald-800">
                  {retMonto > 0 ? `Neto a cobrar (${METODO_LABEL[metodo]})` : "Total efectivo a cobrar"}
                </span>
                <span className="text-xl font-bold tabular-nums text-emerald-800">{fmtGs(totalCobrar)}</span>
              </div>
            </div>
          )}

          {/* Metodo de pago */}
          {clienteSel && cuentas.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Fecha del cobro</label>
                <input
                  type="date"
                  value={fechaPago}
                  onChange={(e) => setFechaPago(e.target.value)}
                  max={new Date().toISOString().slice(0, 10)}
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                />
                <p className="mt-1 text-[10px] text-slate-400">Cuando el cliente entregó el pago (default: hoy).</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Método de pago</label>
                <select
                  value={metodo}
                  onChange={(e) => { setMetodo(e.target.value as (typeof METODOS)[number]); setEntidadId(""); setCuentaCobroId(""); }}
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm bg-white"
                >
                  {METODOS.map((m) => <option key={m} value={m}>{METODO_LABEL[m]}</option>)}
                </select>
              </div>
              {metodo !== "efectivo" && (
                <CuentaSelect
                  cuentas={cuentasBanco}
                  value={cuentaCobroId}
                  onChange={(id) => {
                    setCuentaCobroId(id);
                    // Transferencia: el banco elegido define también la entidad bancaria.
                    if (metodo === "transferencia") {
                      setEntidadId(cuentasBanco.find((c) => c.id === id)?.entidad_bancaria_id ?? "");
                    }
                  }}
                  soloTipo={metodo === "transferencia" ? "banco" : undefined}
                  label={metodo === "transferencia" ? "Banco" : "Cuenta donde se acredita"}
                  required
                  labelClassName="block text-xs font-medium text-gray-600 mb-1"
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm bg-white"
                />
              )}
              {pideBanco && !(metodo === "transferencia" && cuentasBanco.some((c) => c.tipo === "banco")) && (
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">
                    {metodo === "tarjeta" ? "Procesadora / Banco" : "Entidad bancaria"} *
                  </label>
                  <select
                    value={entidadId}
                    onChange={(e) => setEntidadId(e.target.value)}
                    className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm bg-white"
                  >
                    <option value="">— Elegí —</option>
                    {entidadesFiltradas.map((e) => <option key={e.id} value={e.id}>{e.nombre}</option>)}
                  </select>
                </div>
              )}
              {metodo === "cheque" && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Número de cheque *</label>
                    <input
                      value={chequeNumero}
                      onChange={(e) => setChequeNumero(e.target.value)}
                      placeholder="Nº de cheque"
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Fecha de cobro del cheque *</label>
                    <input
                      type="date"
                      value={chequeFechaCobro}
                      onChange={(e) => setChequeFechaCobro(e.target.value)}
                      className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                    <p className="mt-1 text-[10px] text-slate-400">Es independiente de la fecha del recibo.</p>
                  </div>
                </>
              )}
              <div className={pideBanco ? "sm:col-span-2" : ""}>
                <label className="block text-xs font-medium text-gray-600 mb-1">
                  Referencia{pideBanco ? " *" : " (opcional)"}
                </label>
                <input
                  value={referencia}
                  onChange={(e) => setReferencia(e.target.value)}
                  placeholder="Nº comprobante, transferencia…"
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
              {pideBanco && (
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-gray-600 mb-1">Titular (opcional)</label>
                  <input
                    value={titular}
                    onChange={(e) => setTitular(e.target.value)}
                    placeholder="Titular de la cuenta/tarjeta"
                    className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
              )}
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-gray-600 mb-1">Observaciones (opcional)</label>
                <input
                  value={observaciones}
                  onChange={(e) => setObservaciones(e.target.value)}
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={confirmar}
            disabled={guardando || !clienteSel || (totalFacturas <= 0 && totalNc <= 0)}
            className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#4FAEB2] px-5 py-2 text-sm font-medium text-white hover:bg-[#3F8E91] disabled:opacity-50"
          >
            {guardando ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Guardando…
              </>
            ) : (
              <>Cobrar {fmtGs(totalCobrar)} y generar recibo</>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
