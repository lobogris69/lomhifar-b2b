import { NextResponse } from 'next/server';
import nodemailer from 'nodemailer';
import { isEmailConfigured, sendTestEmail, buildTransporter } from '@/lib/email';
import { getAdminSession } from '@/lib/auth';
import { canAccessPath } from '@/lib/admin-roles';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Diagnóstico del SMTP.
 *
 * Acceso: basta con estar logueado en el panel (rol con acceso a
 * /admin/configuracion). Alternativamente, con EMERGENCY_RESET_KEY puesta,
 * también sirve ?key=<KEY> (para scripts o si no se puede entrar al panel).
 *
 * Uso básico (envía un email de prueba con la config actual de Railway):
 *   /api/admin/emergency-email-test?to=<destino>
 *
 * Modo SONDA (prueba varias combinaciones host/puerto con el MISMO
 * usuario/contraseña y dice cuál AUTENTICA bien, sin tocar Railway):
 *   /api/admin/emergency-email-test?probe=1
 *
 * Sirve para cuando la contraseña es correcta pero sigue dando
 * "535 authentication failed": casi siempre es que el SERVIDOR SMTP no es
 * el que toca (Hostinger propio smtp.hostinger.com vs Titan
 * smtp.titan.email) o el puerto/seguridad.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);

  // Guard: sesión de admin (acceso a /admin/configuracion) O clave de emergencia.
  const configuredKey = process.env.EMERGENCY_RESET_KEY;
  const keyOk = Boolean(configuredKey) && (url.searchParams.get('key') ?? '') === configuredKey;
  if (!keyOk) {
    const session = await getAdminSession();
    if (!session || !canAccessPath(session.role, '/admin/configuracion')) {
      return new NextResponse(
        'No autorizado. Inicia sesión en el panel de administración y vuelve a abrir esta URL.',
        { status: 403 },
      );
    }
  }

  const user = (process.env.SMTP_USER ?? '').trim();
  const pass = (process.env.SMTP_PASSWORD ?? '').trim();
  const to = (url.searchParams.get('to') || user || '').trim();

  // Detecta espacios/saltos invisibles: compara longitud real vs recortada.
  function ws(key: string): string {
    const raw = process.env[key];
    if (raw == null || raw === '') return '(vacío)';
    const trimmed = raw.trim();
    if (raw.length !== trimmed.length) {
      return `⚠️ tiene ESPACIOS invisibles (${raw.length} car. reales vs ${trimmed.length} sin espacios)`;
    }
    return 'ok (sin espacios sobrantes)';
  }

  const lines: string[] = [];
  lines.push('=== DIAGNÓSTICO SMTP ===');
  lines.push(`SMTP_HOST      = ${process.env.SMTP_HOST ?? '(vacío)'}`);
  lines.push(`SMTP_PORT      = ${process.env.SMTP_PORT ?? '(vacío)'}`);
  lines.push(`SMTP_SECURE    = ${process.env.SMTP_SECURE ?? '(vacío)'}`);
  lines.push(`SMTP_USER      = ${process.env.SMTP_USER ?? '(vacío)'}  [${ws('SMTP_USER')}]`);
  lines.push(`SMTP_FROM_EMAIL= ${process.env.SMTP_FROM_EMAIL ?? '(vacío)'}`);
  lines.push(`SMTP_PASSWORD  = ${pass ? '(presente, ' + pass.length + ' caracteres)' : '(VACÍO ❌)'}  [${ws('SMTP_PASSWORD')}]`);
  lines.push(`isEmailConfigured() = ${isEmailConfigured()}`);
  lines.push('');

  if (!user || !pass) {
    lines.push('❌ Falta SMTP_USER o SMTP_PASSWORD. Revisa las variables en Railway.');
    return text(lines.join('\n'), 200);
  }

  // -------- MODO SONDA: probar varias combinaciones host/puerto --------
  if (url.searchParams.get('probe')) {
    lines.push('=== SONDA DE SERVIDORES (mismo usuario/contraseña) ===');
    lines.push('Probando qué servidor SMTP autentica bien tu buzón...');
    lines.push('');

    const combos = [
      { host: 'smtp.hostinger.com', port: 465, secure: true },
      { host: 'smtp.hostinger.com', port: 587, secure: false },
      { host: 'smtp.titan.email', port: 465, secure: true },
      { host: 'smtp.titan.email', port: 587, secure: false },
    ];

    let algunaOk = false;
    for (const c of combos) {
      const label = `${c.host}:${c.port} (secure=${c.secure})`;
      try {
        const t = nodemailer.createTransport({
          host: c.host,
          port: c.port,
          secure: c.secure,
          auth: { user, pass },
          connectionTimeout: 12000,
          greetingTimeout: 12000,
        });
        await t.verify();
        algunaOk = true;
        lines.push(`✅ ${label}  → AUTENTICA CORRECTAMENTE`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lines.push(`❌ ${label}  → ${msg.split('\n')[0]}`);
      }
    }

    lines.push('');
    if (algunaOk) {
      lines.push('👉 Pon en Railway el SMTP_HOST/SMTP_PORT/SMTP_SECURE de la línea ✅ y listo.');
    } else {
      lines.push('⚠️ Ninguna combinación autentica → la CONTRASEÑA del buzón no coincide,');
      lines.push('   o el buzón aún no está activo. Resetea la contraseña en Hostinger y');
      lines.push('   vuelve a probar (Emails → pedidos@lomhifar.es → cambiar contraseña).');
    }
    return text(lines.join('\n'), 200);
  }

  // -------- MODO SONDA DE ENVÍO REAL: manda un email de verdad por cada combo --------
  // A diferencia de ?probe=1 (que solo AUTENTICA con verify()), esto hace un
  // sendMail completo y dice qué puerto ENTREGA de verdad. Útil cuando el login
  // va bien pero el envío falla con "Connection closed unexpectedly".
  if (url.searchParams.get('sendprobe')) {
    const dest = to || user;
    lines.push('=== SONDA DE ENVÍO REAL (manda un email de prueba por cada combo) ===');
    lines.push(`Destino: ${dest}`);
    lines.push('');

    const from = `"Lomhifar" <${(process.env.SMTP_FROM_EMAIL ?? user).trim()}>`;
    const combos = [
      { host: 'smtp.hostinger.com', port: 465, secure: true },
      { host: 'smtp.hostinger.com', port: 587, secure: false },
    ];

    let algunaOk = false;
    for (const c of combos) {
      const label = `${c.host}:${c.port} (secure=${c.secure})`;
      try {
        const t = buildTransporter({ host: c.host, port: c.port, secure: c.secure, user, pass });
        await t.sendMail({
          from,
          to: dest,
          subject: `Prueba envío real ${c.port} · Lomhifar`,
          text: `Este email se ha enviado DE VERDAD por ${label}. Si lo recibes, este puerto entrega bien.`,
        });
        algunaOk = true;
        lines.push(`✅ ${label}  → ENVÍO ACEPTADO (revisa si llega a ${dest})`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lines.push(`❌ ${label}  → ${msg.split('\n')[0]}`);
      }
    }

    lines.push('');
    if (algunaOk) {
      lines.push('👉 Mira cuál de los ✅ LLEGA de verdad a tu bandeja y pon ese');
      lines.push('   SMTP_PORT/SMTP_SECURE en Railway (587 → secure=false; 465 → secure=true).');
    } else {
      lines.push('⚠️ Ningún puerto ha aceptado el envío. Puede ser un bloqueo temporal');
      lines.push('   del buzón en Hostinger (límite de envío) o el buzón sin salida SMTP.');
    }
    return text(lines.join('\n'), 200);
  }

  // -------- MODO NORMAL: enviar con la config actual de Railway --------
  if (!to) {
    lines.push('⚠️ Indica un destino con &to=tu-email para probar el envío,');
    lines.push('   o usa &probe=1 para sondear qué servidor SMTP funciona.');
    return text(lines.join('\n'), 200);
  }

  try {
    await sendTestEmail(to);
    lines.push(`✅ ENVÍO CORRECTO. Se ha mandado un email de prueba a ${to}.`);
    lines.push('Revisa esa bandeja (y la carpeta de spam). Si llega, el SMTP funciona.');
    return text(lines.join('\n'), 200);
  } catch (e) {
    lines.push('❌ EL ENVÍO FALLÓ. Error exacto del servidor SMTP:');
    lines.push('');
    lines.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    lines.push('');
    lines.push('Pistas:');
    lines.push('· "535" o "authentication failed" / "Invalid login" → contraseña o SERVIDOR incorrecto.');
    lines.push('   Prueba &probe=1 para ver qué servidor autentica bien tu buzón.');
    lines.push('· "wrong version number" / "SSL" → prueba SMTP_PORT=587 y SMTP_SECURE=false.');
    return text(lines.join('\n'), 200);
  }
}

function text(body: string, status: number) {
  return new NextResponse(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
