/**
 * Envío a la SET al final del día.
 *
 * Las facturas que salen de la caja (Jobs con origen 'auto_venta') se generan
 * y firman al cobrar —con eso ya tienen CDC y QR y el KuDE se imprime al
 * toque— pero el envío a la SET queda para la noche (por defecto 22:00, hora
 * de Asunción). La SET admite transmitir el DE hasta 72 h después de firmado.
 *
 * Variables de entorno:
 *  - SIFEN_ENVIO_DIARIO_HORA: hora (0-23) a partir de la cual se envía. Def. 22.
 *  - SIFEN_ENVIO_INMEDIATO=1: vuelve al comportamiento anterior (envío al toque).
 */
const ZONA = "America/Asuncion";

function horaEnvio(): number {
  const n = Number(process.env.SIFEN_ENVIO_DIARIO_HORA ?? "22");
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 22;
}

/** Milisegundos que faltan para la hora de envío de hoy (0 si ya pasó o si está desactivado). */
export function msHastaEnvioDiario(ahora: Date = new Date()): number {
  if (process.env.SIFEN_ENVIO_INMEDIATO === "1") return 0;
  const partes = new Intl.DateTimeFormat("en-GB", {
    timeZone: ZONA,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ahora);
  const v = (t: string) => Number(partes.find((p) => p.type === t)?.value ?? "0");
  const segAhora = v("hour") * 3600 + v("minute") * 60 + v("second");
  const segEnvio = horaEnvio() * 3600;
  return segAhora >= segEnvio ? 0 : (segEnvio - segAhora) * 1000;
}
