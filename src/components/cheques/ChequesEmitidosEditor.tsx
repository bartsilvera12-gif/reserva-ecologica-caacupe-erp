"use client";

import { Plus, Trash2 } from "lucide-react";

export type ChequeFormRow = { numero: string; banco: string; monto: string; fecha: string };

export const chequeVacio = (monto = ""): ChequeFormRow => ({ numero: "", banco: "", monto, fecha: "" });

/** Suma de importes de las filas (guaraníes enteros). */
export const sumaCheques = (rows: ChequeFormRow[]): number =>
  rows.reduce((s, r) => s + (Math.round(Number(r.monto)) || 0), 0);

/** Devuelve un texto de error si alguna fila está incompleta; null si está todo bien. */
export function validarCheques(rows: ChequeFormRow[]): string | null {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.numero.trim()) return `Cheque ${i + 1}: ingresá el número.`;
    if (!((Number(r.monto) || 0) > 0)) return `Cheque ${i + 1}: ingresá el importe.`;
    if (!r.fecha) return `Cheque ${i + 1}: ingresá la fecha de débito.`;
  }
  const nums = rows.map((r) => r.numero.trim().toLowerCase());
  if (new Set(nums).size !== nums.length) return "Hay dos cheques con el mismo número.";
  return null;
}

export const chequesParaEnviar = (rows: ChequeFormRow[]) =>
  rows.map((r) => ({ numero: r.numero.trim(), banco: r.banco.trim() || undefined, monto: Math.round(Number(r.monto)) || 0, fecha: r.fecha }));

const inputCls =
  "w-full rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#4FAEB2]";

/** Lista de cheques emitidos de una misma operación: número, banco, importe y fecha prevista de débito de cada uno. */
export function ChequesEmitidosEditor({
  rows,
  onChange,
  totalEsperado,
}: {
  rows: ChequeFormRow[];
  onChange: (rows: ChequeFormRow[]) => void;
  /** Si se indica, muestra la diferencia contra este total. */
  totalEsperado?: number;
}) {
  const set = (i: number, patch: Partial<ChequeFormRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const suma = sumaCheques(rows);
  return (
    <div className="space-y-3 sm:col-span-2">
      <p className="text-sm font-medium text-slate-700">Cheques emitidos</p>
      {rows.map((r, i) => (
        <div key={i} className="rounded-lg border border-slate-200 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-600">Cheque {i + 1}</span>
            {rows.length > 1 && (
              <button type="button" onClick={() => onChange(rows.filter((_, k) => k !== i))}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-red-600" aria-label={`Quitar cheque ${i + 1}`}>
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input value={r.numero} onChange={(e) => set(i, { numero: e.target.value })} placeholder="Nº de cheque" maxLength={50} className={inputCls} />
            <input value={r.banco} onChange={(e) => set(i, { banco: e.target.value })} placeholder="Banco (opcional)" maxLength={80} className={inputCls} />
            <input type="number" min={0} step="any" value={r.monto} onChange={(e) => set(i, { monto: e.target.value })} placeholder="Importe" className={`${inputCls} text-right tabular-nums`} />
            <input type="date" value={r.fecha} onChange={(e) => set(i, { fecha: e.target.value })} aria-label={`Fecha de débito del cheque ${i + 1}`} className={inputCls} />
          </div>
        </div>
      ))}
      <button type="button" onClick={() => onChange([...rows, chequeVacio()])}
        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
        <Plus className="h-3.5 w-3.5" /> Agregar otro cheque
      </button>
      <p className="text-[11px] text-slate-500">
        Total en cheques: <span className="font-semibold">{suma.toLocaleString("es-PY")}</span>
        {totalEsperado != null && suma !== Math.round(totalEsperado) && (
          <span className="text-amber-600"> · debe coincidir con {Math.round(totalEsperado).toLocaleString("es-PY")}</span>
        )}
        . Cada cheque queda pendiente en Control de cheques hasta confirmar su débito; el saldo del banco baja recién ahí.
      </p>
    </div>
  );
}
