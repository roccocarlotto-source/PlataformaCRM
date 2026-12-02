import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Prisma } from "@prisma/client";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Db } from "../lib/prisma";
import { logger } from "../lib/logger";
import { AppError } from "../utils/AppError";
import {
  cambiarAsistenteDeAyuda,
  cambiarEdicionDeOrganizacion,
  cambiarRubroDeOrganizacion,
  createOrganizationWithFoundingAdmin,
  primaryCorsOrigin,
  type OrganizationAdminDeps,
} from "./organizationAdmin.service";

// ---------------------------------------------------------------------------
// SIN BASE NI SUPABASE: cada dependencia externa del service entra por `deps`
// (ver el encabezado de organizationAdmin.service.ts) y acá se reemplaza por
// una función que registra con qué la llamaron. Lo que se prueba es el
// ORDEN y la COMPENSACIÓN —qué se escribió y qué se borró en cada camino—,
// que es exactamente lo que un test contra la base real no puede afirmar
// cuando Supabase está en el medio. El endpoint entero, contra Postgres y
// GoTrue reales, lo cubre organizationAdmin.controller.integration-test.ts.
// ---------------------------------------------------------------------------

const ROLE_ADMIN = { id: "role-admin", name: "ADMIN" };
const AUTH_USER_ID = "11111111-1111-4111-8111-111111111111";

interface Registro {
  invites: { email: string; options: unknown }[];
  // Las identidades creadas SIN mail (createUser): el alta de QA.
  identidadesSinMail: { email: string; email_confirm: boolean }[];
  deletedAuthUsers: string[];
  organizationsCreated: {
    name: string;
    slug: string;
    edition: string;
    industry: string;
    isDemo?: boolean;
    isQa?: boolean;
  }[];
  usersCreated: Record<string, unknown>[];
  procesosFijos: string[];
  configuracionesDeClinica: string[];
  automatizacionesDeClinica: string[];
  // docs/primera-clinica.md §4: el perfil con que se creó cada una (null = sin perfil, MEDICO).
  perfilesDeClinica: (string | null)[];
  // ISSUE-024: el término con que se creó cada una (null = sin término, PACIENTE).
  terminosDeClinica: (string | null)[];
}

interface Escenario {
  deps: OrganizationAdminDeps;
  registro: Registro;
}

interface Opciones {
  usuarioExistente?: boolean;
  invitacionPendiente?: boolean;
  organizacionExistente?: boolean;
  inviteError?: { code?: string; message: string };
  fallaTransaccion?: unknown;
  fallaDeleteUser?: boolean;
  esencialHabilitada?: boolean;
  clinicaHabilitada?: boolean;
}

// Un `tx` de mentira: el service solo lo pasa de largo a los repositorios
// inyectados, que acá también son de mentira, así que nunca se toca.
const TX = {} as Db;

function armar(opciones: Opciones = {}): Escenario {
  const registro: Registro = {
    invites: [],
    identidadesSinMail: [],
    deletedAuthUsers: [],
    organizationsCreated: [],
    usersCreated: [],
    procesosFijos: [],
    configuracionesDeClinica: [],
    automatizacionesDeClinica: [],
    perfilesDeClinica: [],
    terminosDeClinica: [],
  };

  const supabaseAdmin = {
    auth: {
      admin: {
        inviteUserByEmail: async (email: string, options: unknown) => {
          registro.invites.push({ email, options });
          if (opciones.inviteError) {
            return { data: { user: null }, error: opciones.inviteError };
          }
          return { data: { user: { id: AUTH_USER_ID, email } }, error: null };
        },
        createUser: async (attrs: { email: string; email_confirm: boolean }) => {
          registro.identidadesSinMail.push({
            email: attrs.email,
            email_confirm: attrs.email_confirm,
          });
          return { data: { user: { id: AUTH_USER_ID, email: attrs.email } }, error: null };
        },
        deleteUser: async (id: string) => {
          if (opciones.fallaDeleteUser) {
            throw new Error("GoTrue caído");
          }
          registro.deletedAuthUsers.push(id);
          return { data: { user: null }, error: null };
        },
      },
    },
  } as unknown as SupabaseClient;

  const deps: OrganizationAdminDeps = {
    supabaseAdmin: () => supabaseAdmin,
    frontendOrigin: "https://app.test",
    findUserByEmail: async () => (opciones.usuarioExistente ? { id: "otro" } : null),
    findPendingInvitationByEmail: async () => (opciones.invitacionPendiente ? { id: "inv" } : null),
    findOrganizationBySlug: async () =>
      opciones.organizacionExistente ? { id: "org-vieja" } : null,
    findRoleByName: async () => ROLE_ADMIN,
    createOrganization: async (data) => {
      registro.organizationsCreated.push(data);
      return { id: "org-nueva", ...data };
    },
    createUser: async (data) => {
      registro.usersCreated.push(data);
      return data;
    },
    createProcesoDeVentaFijo: async (organizationId) => {
      registro.procesosFijos.push(organizationId);
      return { id: "pipeline-fijo" };
    },
    esencialHabilitada: opciones.esencialHabilitada ?? false,
    createClinicSettings: async (organizationId, _db, healthProfile, contactTerm) => {
      registro.configuracionesDeClinica.push(organizationId);
      registro.perfilesDeClinica.push(healthProfile ?? null);
      registro.terminosDeClinica.push(contactTerm ?? null);
      return { organizationId };
    },
    createAutomatizacionesDeClinica: async (organizationId, db) => {
      assert.equal(db, TX, "en la transacción del alta");
      registro.automatizacionesDeClinica.push(organizationId);
      return { count: 5 };
    },
    clinicaHabilitada: opciones.clinicaHabilitada ?? false,
    transaction: async (fn) => {
      if (opciones.fallaTransaccion !== undefined) {
        throw opciones.fallaTransaccion;
      }
      return fn(TX);
    },
  };

  return { deps, registro };
}

const INPUT = {
  organizationName: "Automotora Pérez",
  adminFullName: "Juan Pérez",
  adminEmail: "  Juan.Perez@Example.test ",
};

async function esperarAppError(fn: () => Promise<unknown>, status: number): Promise<AppError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof AppError, `esperaba AppError, vino ${String(err)}`);
    assert.equal(err.statusCode, status);
    return err;
  }
  assert.fail(`esperaba un AppError ${String(status)} y no lanzó nada`);
}

test("camino feliz: pre-chequeos, invite con redirectTo al frontend, Organization + User ADMIN, sin compensación", async () => {
  const { deps, registro } = armar();

  const result = await createOrganizationWithFoundingAdmin(INPUT, deps);

  // El email viaja normalizado (trim + lowercase) a todos lados.
  assert.deepEqual(registro.invites, [
    {
      email: "juan.perez@example.test",
      options: {
        data: { full_name: "Juan Pérez" },
        redirectTo: "https://app.test/reset-password",
      },
    },
  ]);
  assert.deepEqual(registro.organizationsCreated, [
    {
      name: "Automotora Pérez",
      slug: "automotora-perez",
      edition: "COMPLETA",
      industry: "AUTOMOTORA",
    },
  ]);
  assert.deepEqual(registro.usersCreated, [
    {
      id: AUTH_USER_ID,
      organizationId: "org-nueva",
      roleId: ROLE_ADMIN.id,
      email: "juan.perez@example.test",
      fullName: "Juan Pérez",
    },
  ]);
  assert.deepEqual(registro.deletedAuthUsers, []);

  assert.deepEqual(result, {
    organization: {
      id: "org-nueva",
      name: "Automotora Pérez",
      slug: "automotora-perez",
      edition: "COMPLETA",
      industry: "AUTOMOTORA",
    },
    admin: {
      id: AUTH_USER_ID,
      email: "juan.perez@example.test",
      fullName: "Juan Pérez",
      role: "ADMIN",
    },
  });
});

test("nombre que slugifica a vacío: 400 antes de tocar nada", async () => {
  const { deps, registro } = armar();

  await esperarAppError(
    () => createOrganizationWithFoundingAdmin({ ...INPUT, organizationName: "株式会社" }, deps),
    400,
  );
  assert.equal(registro.invites.length, 0);
});

test("conflicto de email (ya hay User con ese email): 409 sin invitar ni escribir", async () => {
  const { deps, registro } = armar({ usuarioExistente: true });

  const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
  assert.equal(err.message, "Ya existe una cuenta con ese email");
  assert.equal(registro.invites.length, 0);
  assert.equal(registro.organizationsCreated.length, 0);
});

test("invitación pendiente para ese email: 409 sin invitar ni escribir", async () => {
  const { deps, registro } = armar({ invitacionPendiente: true });

  await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
  assert.equal(registro.invites.length, 0);
  assert.equal(registro.organizationsCreated.length, 0);
});

test("conflicto de slug (ya hay Organization con ese nombre): 409 sin invitar ni escribir", async () => {
  const { deps, registro } = armar({ organizacionExistente: true });

  const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
  assert.equal(err.message, "Ya existe una organización con ese nombre");
  assert.equal(registro.invites.length, 0);
  assert.equal(registro.organizationsCreated.length, 0);
});

test("si Supabase falla al invitar: no se creó nada en Postgres y no hay nada que compensar", async () => {
  const { deps, registro } = armar({ inviteError: { message: "smtp caído" } });
  const errorLog = mock.method(logger, "error", () => undefined);
  try {
    const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 502);
    assert.equal(err.message, "No se pudo enviar la invitación");
  } finally {
    errorLog.mock.restore();
  }

  assert.equal(registro.invites.length, 1);
  assert.equal(registro.organizationsCreated.length, 0);
  assert.equal(registro.usersCreated.length, 0);
  assert.deepEqual(registro.deletedAuthUsers, []);
});

test("si Supabase rechaza el email por duplicado (email_exists): 409, no 502", async () => {
  const { deps } = armar({
    inviteError: {
      code: "email_exists",
      message: "A user with this email address has already been registered",
    },
  });

  const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
  assert.equal(err.message, "Ese email ya está registrado en la plataforma");
});

test("si Prisma falla después de Supabase: se borra la identidad recién creada y sube el error traducido", async () => {
  const { deps, registro } = armar({ fallaTransaccion: new Error("postgres caído") });
  const errorLog = mock.method(logger, "error", () => undefined);
  try {
    await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 500);
  } finally {
    errorLog.mock.restore();
  }

  assert.equal(registro.invites.length, 1);
  assert.deepEqual(registro.deletedAuthUsers, [AUTH_USER_ID]);
});

test("P2002 en la transacción se traduce a 409 por slug o por email, y también compensa", async () => {
  const p2002 = (target: string[]) =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
      meta: { target },
    });

  {
    const { deps, registro } = armar({ fallaTransaccion: p2002(["slug"]) });
    const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
    assert.equal(err.message, "Ya existe una organización con ese nombre");
    assert.deepEqual(registro.deletedAuthUsers, [AUTH_USER_ID]);
  }
  {
    const { deps, registro } = armar({ fallaTransaccion: p2002(["email"]) });
    const err = await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 409);
    assert.equal(err.message, "Ya existe una cuenta con ese email");
    assert.deepEqual(registro.deletedAuthUsers, [AUTH_USER_ID]);
  }
});

test("si además falla el borrado de la identidad: el error que sube es el original y el huérfano queda en el log", async () => {
  const { deps } = armar({
    fallaTransaccion: new Error("postgres caído"),
    fallaDeleteUser: true,
  });
  const errorLog = mock.method(logger, "error", () => undefined);
  try {
    await esperarAppError(() => createOrganizationWithFoundingAdmin(INPUT, deps), 500);

    const huerfano = errorLog.mock.calls.find((call) => {
      const [payload] = call.arguments as [{ orphanedAuthUserId?: string }];
      return payload.orphanedAuthUserId === AUTH_USER_ID;
    });
    assert.ok(huerfano, "el id de la identidad huérfana tiene que quedar en el log");
  } finally {
    errorLog.mock.restore();
  }
});

test("primaryCorsOrigin toma el primer origen de la lista separada por comas, sin espacios", () => {
  assert.equal(primaryCorsOrigin("https://app.test"), "https://app.test");
  assert.equal(primaryCorsOrigin(" https://app.test , http://localhost:5173"), "https://app.test");
});

// ---------------------------------------------------------------------------
// Ediciones (docs/ediciones.md §10, PR 4): la llave ESENCIAL_HABILITADA, con
// sus dos valores.
// ---------------------------------------------------------------------------

test("sin edición: COMPLETA, sin proceso de venta fijo (el alta de siempre)", async () => {
  const { deps, registro } = armar();

  const result = await createOrganizationWithFoundingAdmin(INPUT, deps);

  assert.equal(result.organization.edition, "COMPLETA");
  assert.equal(registro.organizationsCreated[0].edition, "COMPLETA");
  assert.deepEqual(registro.procesosFijos, []);
});

test("ESENCIAL con la llave en false: 400 antes de escribir nada (ni el mail de invitación)", async () => {
  const { deps, registro } = armar({ esencialHabilitada: false });

  const err = await esperarAppError(
    () => createOrganizationWithFoundingAdmin({ ...INPUT, edition: "ESENCIAL" }, deps),
    400,
  );

  assert.match(err.message, /ESENCIAL todavía no está disponible/);
  assert.deepEqual(registro.invites, []);
  assert.deepEqual(registro.organizationsCreated, []);
  assert.deepEqual(registro.procesosFijos, []);
});

test("ESENCIAL con la llave en true: la organización nace ESENCIAL con su proceso de venta fijo", async () => {
  const { deps, registro } = armar({ esencialHabilitada: true });

  const result = await createOrganizationWithFoundingAdmin({ ...INPUT, edition: "ESENCIAL" }, deps);

  assert.equal(result.organization.edition, "ESENCIAL");
  assert.equal(registro.organizationsCreated[0].edition, "ESENCIAL");
  assert.deepEqual(registro.procesosFijos, ["org-nueva"]);
  assert.equal(registro.usersCreated.length, 1);
});

test("COMPLETA explícita con la llave en true: tampoco crea proceso fijo", async () => {
  const { deps, registro } = armar({ esencialHabilitada: true });

  const result = await createOrganizationWithFoundingAdmin({ ...INPUT, edition: "COMPLETA" }, deps);

  assert.equal(result.organization.edition, "COMPLETA");
  assert.deepEqual(registro.procesosFijos, []);
});

// ---------------------------------------------------------------------------
// Subir de edición: el estado de la base lo prueba el test de integración; acá,
// sobre todo, que la caché de autenticación se vacía cuando hay que vaciarla
// (en los tests de integración la caché está apagada, TTL 0, así que allá no
// se ve).
// ---------------------------------------------------------------------------

function depsDeEdicion(estado: "ESENCIAL" | "COMPLETA" | null) {
  const registro = { vaciados: 0, subidas: 0 };
  let actual = estado;
  return {
    registro,
    deps: {
      subirACompleta: async () => {
        if (actual !== "ESENCIAL") return 0;
        actual = "COMPLETA";
        registro.subidas++;
        return 1;
      },
      edicionActual: async (id: string) => (actual ? { id, edition: actual } : null),
      vaciarCacheDeAuth: () => {
        registro.vaciados++;
      },
    },
  };
}

test("subir de ESENCIAL a COMPLETA: cambia y vacía la caché de autenticación una vez", async () => {
  const { deps, registro } = depsDeEdicion("ESENCIAL");
  const result = await cambiarEdicionDeOrganizacion("org-1", "COMPLETA", deps);
  assert.deepEqual(result, { id: "org-1", edition: "COMPLETA" });
  assert.deepEqual(registro, { vaciados: 1, subidas: 1 });
});

test("pedir la edición que ya tiene: 200 sin cambios y sin vaciar la caché", async () => {
  for (const edicion of ["COMPLETA", "ESENCIAL"] as const) {
    const { deps, registro } = depsDeEdicion(edicion);
    const result = await cambiarEdicionDeOrganizacion("org-1", edicion, deps);
    assert.deepEqual(result, { id: "org-1", edition: edicion });
    assert.deepEqual(registro, { vaciados: 0, subidas: 0 });
  }
});

test("bajar de COMPLETA a ESENCIAL: 409, sin vaciar la caché", async () => {
  const { deps, registro } = depsDeEdicion("COMPLETA");
  await esperarAppError(() => cambiarEdicionDeOrganizacion("org-1", "ESENCIAL", deps), 409);
  assert.equal(registro.vaciados, 0);
});

test("organización inexistente o dada de baja: 404", async () => {
  const { deps } = depsDeEdicion(null);
  await esperarAppError(() => cambiarEdicionDeOrganizacion("org-1", "COMPLETA", deps), 404);
});

// ---------------------------------------------------------------------------
// Rubros (docs/rubros.md §15, R3): la llave CLINICA_HABILITADA, con sus dos
// valores, y la configuración de la clínica en la transacción del alta.
// ---------------------------------------------------------------------------

test("sin rubro: AUTOMOTORA, sin nada de clínica (el alta de siempre)", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: true });

  const result = await createOrganizationWithFoundingAdmin(INPUT, deps);

  assert.equal(result.organization.industry, "AUTOMOTORA");
  assert.equal(registro.organizationsCreated[0].industry, "AUTOMOTORA");
  assert.deepEqual(registro.configuracionesDeClinica, []);
  assert.deepEqual(registro.automatizacionesDeClinica, [], "una automotora nace sin reglas");
});

test("CLINICA con la llave en false: 400 antes de escribir nada (ni el mail de invitación)", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: false });

  const err = await esperarAppError(
    () => createOrganizationWithFoundingAdmin({ ...INPUT, industry: "CLINICA" }, deps),
    400,
  );

  assert.match(err.message, /CLINICA todavía no está disponible/);
  assert.deepEqual(registro.invites, []);
  assert.deepEqual(registro.organizationsCreated, []);
  assert.deepEqual(registro.configuracionesDeClinica, []);
});

test("CLINICA con la llave en true: nace CLINICA con su configuración, en la misma transacción", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: true });

  const result = await createOrganizationWithFoundingAdmin({ ...INPUT, industry: "CLINICA" }, deps);

  assert.equal(result.organization.industry, "CLINICA");
  assert.equal(registro.organizationsCreated[0].industry, "CLINICA");
  assert.deepEqual(registro.configuracionesDeClinica, ["org-nueva"]);
  assert.deepEqual(registro.automatizacionesDeClinica, ["org-nueva"], "con sus reglas apagadas");
  assert.deepEqual(registro.procesosFijos, [], "COMPLETA: sin proceso fijo");
});

test("perfil de salud (docs/primera-clinica.md §4): CLINICA con ESTETICA lo pasa a su configuración; sin él, ninguno (MEDICO)", async () => {
  const conPerfil = armar({ clinicaHabilitada: true });
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, industry: "CLINICA", healthProfile: "ESTETICA" },
    conPerfil.deps,
  );
  assert.deepEqual(conPerfil.registro.perfilesDeClinica, ["ESTETICA"]);

  const sinPerfil = armar({ clinicaHabilitada: true });
  await createOrganizationWithFoundingAdmin({ ...INPUT, industry: "CLINICA" }, sinPerfil.deps);
  assert.deepEqual(sinPerfil.registro.perfilesDeClinica, [null]);
});

test("perfil de salud sin CLINICA: 400 antes de escribir nada", async () => {
  for (const industry of [undefined, "AUTOMOTORA"] as const) {
    const { deps, registro } = armar({ clinicaHabilitada: true });
    const err = await esperarAppError(
      () =>
        createOrganizationWithFoundingAdmin(
          { ...INPUT, industry, healthProfile: "ESTETICA" },
          deps,
        ),
      400,
    );
    assert.match(err.message, /solo se elige para una organización CLINICA/);
    assert.deepEqual(registro.invites, []);
    assert.deepEqual(registro.organizationsCreated, []);
  }
});

test("término del contacto (ISSUE-024): CLINICA con CLIENTE lo pasa a su configuración; sin él, ninguno (PACIENTE)", async () => {
  const conTermino = armar({ clinicaHabilitada: true });
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, industry: "CLINICA", contactTerm: "CLIENTE" },
    conTermino.deps,
  );
  assert.deepEqual(conTermino.registro.terminosDeClinica, ["CLIENTE"]);

  const sinTermino = armar({ clinicaHabilitada: true });
  await createOrganizationWithFoundingAdmin({ ...INPUT, industry: "CLINICA" }, sinTermino.deps);
  assert.deepEqual(sinTermino.registro.terminosDeClinica, [null]);
});

test("término del contacto sin CLINICA: 400 antes de escribir nada", async () => {
  for (const industry of [undefined, "AUTOMOTORA"] as const) {
    const { deps, registro } = armar({ clinicaHabilitada: true });
    const err = await esperarAppError(
      () =>
        createOrganizationWithFoundingAdmin({ ...INPUT, industry, contactTerm: "CLIENTE" }, deps),
      400,
    );
    assert.match(err.message, /término del contacto solo se elige para una organización CLINICA/);
    assert.deepEqual(registro.invites, []);
    assert.deepEqual(registro.organizationsCreated, []);
  }
});

test("CLINICA y ESENCIAL: la configuración de la clínica y el proceso fijo, los dos", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: true, esencialHabilitada: true });

  await createOrganizationWithFoundingAdmin(
    { ...INPUT, edition: "ESENCIAL", industry: "CLINICA" },
    deps,
  );

  assert.deepEqual(registro.procesosFijos, ["org-nueva"]);
  assert.deepEqual(registro.configuracionesDeClinica, ["org-nueva"]);
  assert.deepEqual(registro.automatizacionesDeClinica, ["org-nueva"]);
});

// R19 (docs/rubros.md §12.1): la opción clinicaDemo es la única que crea una
// clínica con la llave en false, y solo con el nombre de la demo.
test("clinicaDemo con la llave en false: la Clínica Demo nace CLINICA con su configuración", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: false, esencialHabilitada: true });

  const result = await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Clínica Demo Norte", edition: "ESENCIAL", industry: "CLINICA" },
    deps,
    { clinicaDemo: true },
  );

  assert.equal(result.organization.industry, "CLINICA");
  assert.equal(registro.organizationsCreated[0].slug, "clinica-demo-norte");
  assert.deepEqual(registro.configuracionesDeClinica, ["org-nueva"]);
  assert.deepEqual(
    registro.automatizacionesDeClinica,
    [],
    "la demo crea sus propias reglas (con su QR)",
  );
});

test("clinicaDemo no es un bypass: otro nombre u otro rubro dan 400 sin invitar a nadie", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: false });

  for (const input of [
    { ...INPUT, organizationName: "Clínica Real", industry: "CLINICA" as const },
    { ...INPUT, organizationName: "Clínica Demo", industry: "AUTOMOTORA" as const },
    { ...INPUT, organizationName: "Clínica Demolición", industry: "CLINICA" as const },
  ]) {
    await esperarAppError(
      () => createOrganizationWithFoundingAdmin(input, deps, { clinicaDemo: true }),
      400,
    );
  }
  assert.deepEqual(registro.invites, []);
  assert.deepEqual(registro.organizationsCreated, []);
});

// Las dos demos nacen en modo demo (docs/taller-demo.md): la bandera la pone
// solo el alta con su opción, y ningún alta común.
test("clinicaDemo y tallerDemo ponen is_demo; el alta común nunca", async () => {
  const demoClinica = armar({ clinicaHabilitada: false, esencialHabilitada: true });
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Clínica Demo", edition: "ESENCIAL", industry: "CLINICA" },
    demoClinica.deps,
    { clinicaDemo: true },
  );
  assert.equal(demoClinica.registro.organizationsCreated[0].isDemo, true);

  const demoTaller = armar({});
  const result = await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Taller Demo Este", industry: "AUTOMOTORA" },
    demoTaller.deps,
    { tallerDemo: true },
  );
  assert.equal(result.organization.industry, "AUTOMOTORA");
  assert.equal(demoTaller.registro.organizationsCreated[0].slug, "taller-demo-este");
  assert.equal(demoTaller.registro.organizationsCreated[0].isDemo, true);
  assert.deepEqual(demoTaller.registro.configuracionesDeClinica, []);

  const comun = armar({});
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Taller Demo" },
    comun.deps,
  );
  assert.equal(comun.registro.organizationsCreated[0].isDemo, undefined);
});

test("tallerDemo no es un bypass: otro nombre u otro rubro dan 400 sin invitar a nadie", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: true });
  for (const input of [
    { ...INPUT, organizationName: "Automotora Real" },
    { ...INPUT, organizationName: "Taller Demo", industry: "CLINICA" as const },
    { ...INPUT, organizationName: "Taller Demolición" },
  ]) {
    await esperarAppError(
      () => createOrganizationWithFoundingAdmin(input, deps, { tallerDemo: true }),
      400,
    );
  }
  assert.deepEqual(registro.invites, []);
  assert.deepEqual(registro.organizationsCreated, []);
});

test("sin la opción, el nombre de la demo no alcanza: CLINICA con la llave en false sigue en 400", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: false });

  await esperarAppError(
    () =>
      createOrganizationWithFoundingAdmin(
        { ...INPUT, organizationName: "Clínica Demo", industry: "CLINICA" },
        deps,
      ),
    400,
  );
  assert.deepEqual(registro.invites, []);
});

test("si la transacción falla en una clínica: se compensa la identidad igual que siempre", async () => {
  const { deps, registro } = armar({
    clinicaHabilitada: true,
    fallaTransaccion: new Error("boom"),
  });

  await esperarAppError(
    () => createOrganizationWithFoundingAdmin({ ...INPUT, industry: "CLINICA" }, deps),
    500,
  );
  assert.deepEqual(registro.deletedAuthUsers, [AUTH_USER_ID]);
});

test("cambiar a CLINICA con la llave en false: 400 sin abrir la transacción", async () => {
  let transacciones = 0;
  await esperarAppError(
    () =>
      cambiarRubroDeOrganizacion("org-1", "CLINICA", {
        clinicaHabilitada: false,
        transaction: async () => {
          transacciones++;
          throw new Error("no debería abrirse");
        },
        vaciarCacheDeAuth: () => assert.fail("no debería vaciar la caché"),
      }),
    400,
  );
  assert.equal(transacciones, 0);
});

// ---------------------------------------------------------------------------
// El asistente "¿Cómo se hace?": prenderlo o apagarlo. Lo que importa es que la
// caché de auth se vacíe solo si se escribió (sin eso /api/me miente hasta el
// TTL), y que una organización que no existe sea 404.
// ---------------------------------------------------------------------------

test("cambiarAsistenteDeAyuda: guarda, vacía la caché de auth y devuelve el estado", async () => {
  const guardados: [string, boolean][] = [];
  let vaciados = 0;
  const result = await cambiarAsistenteDeAyuda("org-1", false, {
    guardar: (organizationId, enabled) => {
      guardados.push([organizationId, enabled]);
      return Promise.resolve(1);
    },
    vaciarCacheDeAuth: () => {
      vaciados++;
    },
  });
  assert.deepEqual(result, { id: "org-1", helpAssistantEnabled: false });
  assert.deepEqual(guardados, [["org-1", false]]);
  assert.equal(vaciados, 1);
});

test("cambiarAsistenteDeAyuda: una organización inexistente o dada de baja es 404, sin tocar la caché", async () => {
  await esperarAppError(
    () =>
      cambiarAsistenteDeAyuda("org-1", true, {
        guardar: () => Promise.resolve(0),
        vaciarCacheDeAuth: () => assert.fail("no debería vaciar la caché"),
      }),
    404,
  );
});

// ---------------------------------------------------------------------------
// Monitoreo sintético (docs/monitoreo-sintetico.md §4.1, P7): el alta de QA.
// Nace demo y con la marca is_qa, solo con el slug de QA de su rubro, y sin
// mandar ningún mail.
// ---------------------------------------------------------------------------

test("qa: nace demo y de QA, sin mail (createUser), y la Clínica QA saltea la llave y no crea reglas", async () => {
  const taller = armar({});
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Taller QA", adminEmail: "qa.admin.taller-qa@example.com" },
    taller.deps,
    { qa: true },
  );
  assert.deepEqual(taller.registro.invites, [], "ningún mail de invitación");
  assert.deepEqual(taller.registro.identidadesSinMail, [
    { email: "qa.admin.taller-qa@example.com", email_confirm: false },
  ]);
  assert.equal(taller.registro.organizationsCreated[0].slug, "taller-qa");
  assert.equal(taller.registro.organizationsCreated[0].isDemo, true);
  assert.equal(taller.registro.organizationsCreated[0].isQa, true);

  const clinica = armar({ clinicaHabilitada: false, esencialHabilitada: true });
  await createOrganizationWithFoundingAdmin(
    {
      ...INPUT,
      organizationName: "Clínica QA Norte",
      edition: "ESENCIAL",
      industry: "CLINICA",
    },
    clinica.deps,
    { qa: true },
  );
  assert.equal(clinica.registro.organizationsCreated[0].slug, "clinica-qa-norte");
  assert.equal(clinica.registro.organizationsCreated[0].isQa, true);
  assert.deepEqual(clinica.registro.configuracionesDeClinica, ["org-nueva"]);
  assert.deepEqual(clinica.registro.automatizacionesDeClinica, [], "carga las de la demo");
  assert.deepEqual(clinica.registro.invites, []);
});

test("qa no es un bypass: otro nombre, el de una demo u otro rubro dan 400 sin crear nada", async () => {
  const { deps, registro } = armar({ clinicaHabilitada: false });
  for (const input of [
    { ...INPUT, organizationName: "Automotora Real" },
    { ...INPUT, organizationName: "Taller Demo" },
    { ...INPUT, organizationName: "Taller QAnorte" },
    { ...INPUT, organizationName: "Taller QA", industry: "CLINICA" as const },
    { ...INPUT, organizationName: "Clínica QA", industry: "AUTOMOTORA" as const },
    { ...INPUT, organizationName: "Clínica Real", industry: "CLINICA" as const },
  ]) {
    await esperarAppError(
      () => createOrganizationWithFoundingAdmin(input, deps, { qa: true }),
      400,
    );
  }
  // Tampoco se combina con una demo de venta.
  await esperarAppError(
    () =>
      createOrganizationWithFoundingAdmin({ ...INPUT, organizationName: "Taller QA" }, deps, {
        qa: true,
        tallerDemo: true,
      }),
    400,
  );
  assert.deepEqual(registro.invites, []);
  assert.deepEqual(registro.identidadesSinMail, []);
  assert.deepEqual(registro.organizationsCreated, []);
});

test("la marca is_qa la pone solo la opción qa: ni el alta común ni las demos de venta", async () => {
  const comun = armar({});
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Taller QA" },
    comun.deps,
  );
  assert.equal(comun.registro.organizationsCreated[0].isQa, undefined);
  assert.equal(comun.registro.organizationsCreated[0].isDemo, undefined);

  const demo = armar({});
  await createOrganizationWithFoundingAdmin(
    { ...INPUT, organizationName: "Taller Demo" },
    demo.deps,
    { tallerDemo: true },
  );
  assert.equal(demo.registro.organizationsCreated[0].isQa, undefined);
});
