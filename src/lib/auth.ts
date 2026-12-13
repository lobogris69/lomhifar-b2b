import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { sealData, unsealData } from 'iron-session';
import { prisma } from './prisma';
import { generateToken } from './utils';
import { canWrite, hasPermission, PERMISSIONS } from './admin-roles';

const ADMIN_COOKIE = 'lomhifar_admin';
const CUSTOMER_COOKIE = 'lomhifar_session';
const TRUSTED_DEVICE_COOKIE = 'lomhifar_trusted_device';

/**
 * Secreto de reserva para trabajar en local. Está escrito aquí, o sea que
 * está en el repositorio: si se acabara usando en producción, cualquiera que
 * viese el código podría fabricarse una cookie de administrador. La
 * comprobación de longitud que había no lo pillaba, porque esta cadena mide
 * más de 32 caracteres y pasaba el filtro tan tranquila.
 */
const SECRETO_DE_DESARROLLO = 'INSECURE-DEV-ONLY-SESSION-SECRET-CHANGE-ME-PLEASE-32CHARS';

const SESSION_SECRET = process.env.SESSION_SECRET || SECRETO_DE_DESARROLLO;

if (SESSION_SECRET.length < 32 && process.env.NODE_ENV === 'production') {
  throw new Error('SESSION_SECRET debe tener al menos 32 caracteres en producción');
}

/**
 * ¿Estamos firmando las sesiones con el secreto de mentira?
 *
 * Se enseña en Sistema/Reset. No se corta la aplicación aquí a propósito: si
 * ya estuviera corriendo así, cortar dejaría la web caída sin avisar a nadie.
 * Mejor decirlo bien grande y que se arregle poniendo la variable.
 */
export function usandoSecretoDeDesarrollo(): boolean {
  return SESSION_SECRET === SECRETO_DE_DESARROLLO;
}

const ADMIN_TTL = 60 * 60 * 8; // 8 horas
const CUSTOMER_TTL = 60 * 60 * 24 * 90; // 90 días (rolling — se refresca en cada acceso)
const TRUSTED_DEVICE_TTL = 60 * 60 * 24 * 365; // 1 año
// Umbral para refrescar la sesión: si quedan < 30 días, la extendemos al
// volver a 90 días. Evita un write por cada request.
const REFRESH_THRESHOLD_MS = 60 * 60 * 24 * 30 * 1000;

// ============================================================
// Admin session (cookie firmada con iron-session)
// ============================================================

export interface AdminSessionData {
  id: string;
  email: string;
  name?: string;
  role: string;  // SUPER_ADMIN | ADMIN | ORDER_MANAGER
  mustChangePassword?: boolean;
  iat: number;
}

export async function createAdminSession(admin: {
  id: string;
  email: string;
  name?: string | null;
  role: string;
  mustChangePassword?: boolean;
}) {
  const payload: AdminSessionData = {
    id: admin.id,
    email: admin.email,
    name: admin.name ?? undefined,
    role: admin.role,
    mustChangePassword: admin.mustChangePassword ?? false,
    iat: Date.now(),
  };
  const sealed = await sealData(payload, {
    password: SESSION_SECRET,
    ttl: ADMIN_TTL,
  });
  (await cookies()).set(ADMIN_COOKIE, sealed, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: ADMIN_TTL,
  });
}

export async function getAdminSession(): Promise<AdminSessionData | null> {
  const cookie = (await cookies()).get(ADMIN_COOKIE);
  if (!cookie?.value) return null;

  let data: AdminSessionData;
  try {
    data = await unsealData<AdminSessionData>(cookie.value, {
      password: SESSION_SECRET,
      ttl: ADMIN_TTL,
    });
  } catch {
    return null;
  }
  if (!data?.id) return null;

  // El rol y el «está de alta» venían solo de la cookie, que dura 8 horas.
  // O sea que dar de baja a alguien, borrarlo o bajarle el rol no tenía
  // efecto hasta esas 8 horas: seguía entrando y escribiendo con lo que
  // tenía al hacer login. Se vuelve a mirar en la base de datos, que es una
  // consulta por clave primaria.
  try {
    const usuario = await prisma.adminUser.findUnique({
      where: { id: data.id },
      select: { active: true, role: true, email: true, mustChangePassword: true },
    });
    if (!usuario || !usuario.active) return null;
    return {
      ...data,
      email: usuario.email,
      role: usuario.role,
      mustChangePassword: usuario.mustChangePassword,
    };
  } catch {
    // Si la base de datos no contesta no se echa a nadie: se sigue con lo
    // que dice la cookie, que es lo que había hasta ahora.
    return data;
  }
}

export async function destroyAdminSession() {
  (await cookies()).delete(ADMIN_COOKIE);
}

/**
 * Mensaje de error que se lanza cuando un VIEWER intenta hacer una acción
 * de escritura. Usamos un string específico para detectarlo en el cliente
 * si quisiéramos mostrar un toast amigable.
 */
export const READ_ONLY_ERROR =
  'Tu cuenta es de solo lectura (Supervisor). No puedes realizar modificaciones. Si necesitas hacer cambios, contacta con un administrador.';

export const NO_PERMISSION_ERROR =
  'Tu cuenta no tiene permiso para esta operación. Si necesitas hacerla, contacta con un administrador.';

/**
 * Helper centralizado para usar en TODAS las server actions del admin.
 *
 *  - Si no hay sesión → redirige a /admin/login
 *  - Si `opts.write === true` y el rol es VIEWER → lanza READ_ONLY_ERROR
 *  - Si `opts.permission` no lo tiene el rol → lanza NO_PERMISSION_ERROR
 *  - Devuelve la sesión para que el caller pueda usar email, role, etc.
 *
 * OJO con `write` a secas: solo frena al VIEWER. Un gestor de pedidos pasa
 * ese filtro, así que en todo lo que no sean pedidos hay que decir TAMBIÉN
 * qué permiso hace falta. Sin eso, un gestor de pedidos podía borrar
 * farmacias o cambiar los precios llamando a la acción a mano.
 *
 * Ejemplo:
 *   export async function deleteCustomer(formData: FormData) {
 *     await requireAdmin({ write: true, permission: 'CUSTOMERS_WRITE' });
 *     ...
 *   }
 */
export async function requireAdmin(
  opts: { write?: boolean; permission?: keyof typeof PERMISSIONS } = {},
) {
  const session = await getAdminSession();
  if (!session) redirect('/admin/login');
  if (opts.write && !canWrite(session.role)) {
    throw new Error(READ_ONLY_ERROR);
  }
  if (opts.permission && !hasPermission(session.role, opts.permission)) {
    throw new Error(NO_PERMISSION_ERROR);
  }
  return session;
}

// ============================================================
// Customer session (token persistido en BD)
// ============================================================

export async function createCustomerSession(
  customerId: string,
  meta: { ip?: string; userAgent?: string },
) {
  const token = generateToken();
  const expiresAt = new Date(Date.now() + CUSTOMER_TTL * 1000);
  await prisma.customerSession.create({
    data: { customerId, token, expiresAt, ip: meta.ip, userAgent: meta.userAgent },
  });
  (await cookies()).set(CUSTOMER_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: CUSTOMER_TTL,
  });
}

export async function getCustomerSession() {
  const cookie = (await cookies()).get(CUSTOMER_COOKIE);
  if (!cookie?.value) return null;
  const session = await prisma.customerSession.findUnique({
    where: { token: cookie.value },
    include: { customer: true },
  });
  if (!session) return null;
  if (session.expiresAt < new Date()) {
    await prisma.customerSession.delete({ where: { id: session.id } }).catch(() => null);
    return null;
  }
  if (!session.customer.active) return null;

  // Sesión rolling: si queda menos de REFRESH_THRESHOLD (30 días), la
  // refrescamos a 90 días y re-emitimos la cookie con maxAge ampliado.
  // Esto evita el escritura por cada request pero mantiene la sesión
  // viva mientras el cliente entre con regularidad.
  const remainingMs = session.expiresAt.getTime() - Date.now();
  if (remainingMs < REFRESH_THRESHOLD_MS) {
    const newExpiry = new Date(Date.now() + CUSTOMER_TTL * 1000);
    await prisma.customerSession
      .update({
        where: { id: session.id },
        data: { expiresAt: newExpiry },
      })
      .catch(() => null);
    try {
      (await cookies()).set(CUSTOMER_COOKIE, cookie.value, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: CUSTOMER_TTL,
      });
    } catch {
      // cookies().set puede fallar fuera de Server Action / Route Handler;
      // si pasa, simplemente no refrescamos la cookie (la BD ya está actualizada
      // y se intentará de nuevo en la próxima request).
    }
  }

  return session;
}

export async function destroyCustomerSession() {
  const cookie = (await cookies()).get(CUSTOMER_COOKIE);
  if (cookie?.value) {
    await prisma.customerSession
      .delete({ where: { token: cookie.value } })
      .catch(() => null);
  }
  (await cookies()).delete(CUSTOMER_COOKIE);
  // Al hacer logout explícito también borramos el "dispositivo de confianza"
  // para evitar sorpresas (si el usuario cierra sesión es porque NO quiere
  // entrar automáticamente la próxima vez).
  (await cookies()).delete(TRUSTED_DEVICE_COOKIE);
}

// ============================================================
// "Dispositivo de confianza" — cookie firmada con iron-session
// Una vez el cliente ha verificado un código por email, marcamos este
// navegador como confiable durante 1 año. En logins posteriores, si el
// CIF + email coinciden con el customerId guardado en la cookie, NO
// pedimos código de nuevo — entra directamente.
// ============================================================

interface TrustedDevicePayload {
  customerId: string;
  iat: number;
}

export async function setTrustedDevice(customerId: string): Promise<void> {
  const payload: TrustedDevicePayload = { customerId, iat: Date.now() };
  const sealed = await sealData(payload, {
    password: SESSION_SECRET,
    ttl: TRUSTED_DEVICE_TTL,
  });
  (await cookies()).set(TRUSTED_DEVICE_COOKIE, sealed, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: TRUSTED_DEVICE_TTL,
  });
}

export async function getTrustedDeviceCustomerId(): Promise<string | null> {
  const cookie = (await cookies()).get(TRUSTED_DEVICE_COOKIE);
  if (!cookie?.value) return null;
  try {
    const data = await unsealData<TrustedDevicePayload>(cookie.value, {
      password: SESSION_SECRET,
      ttl: TRUSTED_DEVICE_TTL,
    });
    return data?.customerId ?? null;
  } catch {
    return null;
  }
}
