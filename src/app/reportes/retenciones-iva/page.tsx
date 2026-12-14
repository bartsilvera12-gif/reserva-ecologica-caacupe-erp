"use client";

import { useCallback, useEffect, useState } from "react";
import PageHeader from "@/components/ui/PageHeader";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";

type Fila = {
  numero_comprobante: string;
  fecha_retencion: string;
  numero_recibo: string;
  cliente_nombre: string;
  cliente_documento: string | null;
  monto: number;
  facturas: number;
};

function fmtGs(n: number) {
  return "Gs. " + Math.round(n).toLocaleString("es-PY");
}
function fmtFecha(s: string) {
  const [y, m, d] = String(s).slice(0, 10).split("-");
  return d && m && y ? `${d}/${m}/${y}` : s;
}

export default function RetencionesIvaPage() {
  const hoy = new Date().toISOString().slice(0, 10);
  const [desde, setDesde] = useState(hoy.slice(0, 8) + "01");
  const [hasta, setHasta] = useState(hoy);
  const [cliente, setCliente] = useState("");
  const [filas, setFilas] = useState<Fila[]>([]);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    setCargando(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ desde, hasta, cliente });
      const res = await fetchWithSupabaseSession(`/api/reportes/retenciones-iva?${qs}`, { cache: "no-store" });
      const j = await res.json();
      if (!res.ok || j?.success === false) {
        setError(j?.error ?? "No se pudo cargar el reporte.");
        setFilas([]);
      } else {
        setFilas((j.data?.retenciones ?? []) as Fila[]);
      }
    } catch {
      setError("Error de red.");
    } finally {
      setCargando(false);
    }
  }, [desde, hasta, cliente]);

  useEffect(() => {
    void cargar();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const total = filas.reduce((s, f) => s + f.monto, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Zentra · Reportes"
        title="Retenciones de IVA recibidas"
        description="Retenciones que los clientes descontaron al pagar, por cliente y período."
      />
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Desde</label>
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} className="rounded-md border border-gray-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Hasta</label>
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} className="rounded-md border border-gray-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Cliente (nombre o RUC)</label>
          <input value={cliente} onChange={(e) => setCliente(e.target.value)} className="rounded-md border border-gray-300 px-3 py-2 text-sm" />
        </div>
        <button type="button" onClick={() => void cargar()} className="rounded-md bg-[#4FAEB2] px-4 py-2 text-sm font-medium text-white hover:bg-[#3F8E91]">
          Filtrar
        </button>
      </div>
      {error && <div className="rounded-md bg-red-50 border border-red-200 p-2.5 text-sm text-red-700">{error}</div>}
      <div className="overflow-x-auto rounded-md border border-slate-200">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
            <tr>
              <th className="py-2 px-3 text-left">Fecha</th>
              <th className="py-2 px-3 text-left">Comprobante</th>
              <th className="py-2 px-3 text-left">Cliente</th>
              <th className="py-2 px-3 text-left">RUC</th>
              <th className="py-2 px-3 text-left">Recibo</th>
              <th className="py-2 px-3 text-right">Monto retenido</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {cargando ? (
              <tr><td colSpan={6} className="py-6 text-center text-xs text-slate-500">Cargando…</td></tr>
            ) : filas.length === 0 ? (
              <tr><td colSpan={6} className="py-6 text-center text-xs text-slate-500">Sin retenciones en el período.</td></tr>
            ) : (
              filas.map((f, i) => (
                <tr key={i}>
                  <td className="py-2 px-3">{fmtFecha(f.fecha_retencion)}</td>
                  <td className="py-2 px-3 font-mono text-xs">{f.numero_comprobante}</td>
                  <td className="py-2 px-3">{f.cliente_nombre}</td>
                  <td className="py-2 px-3 font-mono text-xs">{f.cliente_documento ?? "—"}</td>
                  <td className="py-2 px-3 font-mono text-xs">{f.numero_recibo}</td>
                  <td className="py-2 px-3 text-right tabular-nums">{fmtGs(f.monto)}</td>
                </tr>
              ))
            )}
          </tbody>
          {filas.length > 0 && (
            <tfoot>
              <tr className="bg-slate-50 border-t border-slate-200 font-semibold">
                <td colSpan={5} className="py-2 px-3 text-right text-xs text-slate-600">Total retenido</td>
                <td className="py-2 px-3 text-right tabular-nums">{fmtGs(total)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
