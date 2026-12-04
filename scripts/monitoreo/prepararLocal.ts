/**
 * Arma Taller QA y Clínica QA en el Supabase LOCAL para probar el simulador de
 * punta a punta (scripts/monitoreo/README.md). Usa las altas reales
 * (crearTallerQa, crearClinicaQa), le da al agente del taller un origen de QA
 * y un token del widget, inventa un secreto local para la API de QA y escribe
 * todo en .monitoreo/local.env (gitignored). No imprime ningún secreto.
 *
 * SOLO CONTRA UNA BASE LOCAL: si DATABASE_URL no apunta a localhost, no hace
 * nada.
 *
 *   export $(grep -v '^#' .env.test | xargs)
 *   npx tsx scripts/monitoreo/prepararLocal.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ORIGEN_LOCAL_DEL_WIDGET = "http://monitoreo.localhost";

function esBaseLocal(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function main() {
  if (!esBaseLocal(process.env.DATABASE_URL) || !esBaseLocal(process.env.DIRECT_URL)) {
    console.error("prepararLocal solo corre contra el Supabase local (DATABASE_URL en localhost).");
    process.exit(1);
  }
  // Recién acá: estos módulos leen la configuración del servidor al cargarse.
  // La extensión .js es obligatoria en un import() dinámico (ver index.test.ts).
  const { prisma } = await import("../../src/lib/prisma.js");
  const { crearTallerQa } = await import("../../src/automotora/demo/tallerDemo.service.js");
  const { crearClinicaQa } = await import("../../src/clinicas/demo/clinicaDemo.service.js");
  const { createEmbedToken } = await import("../../src/services/agentEmbedToken.service.js");
  const { registrarAutomatizaciones } =
    await import("../../src/services/automationRegistrations.js");
  const { hashDelSecretoDeQa } = await import("../../src/qa/autenticacion.js");

  // Lo mismo que hace server.ts al arrancar: sin esto, la Clínica queda a
  // medias.
  registrarAutomatizaciones();
  const admin = await prisma.platformAdmin.findFirst({ select: { userId: true } });
  if (!admin) {
    console.error("No hay ningún platform admin en la base local: creá uno antes.");
    process.exit(1);
  }
  const sufijo = `local${Date.now()}${randomUUID().slice(0, 4)}`;
  const taller = await crearTallerQa({ sufijo }, admin.userId);
  const clinica = await crearClinicaQa({ sufijo }, admin.userId);

  const agenteDe = async (organizationId: string) =>
    prisma.agent.findFirstOrThrow({
      where: { organizationId, deletedAt: null, channels: { has: "WHATSAPP" } },
      orderBy: { createdAt: "asc" },
      select: { id: true, allowedOrigins: true },
    });
  const agenteDelTaller = await agenteDe(taller.organization.id);
  const agenteDeLaClinica = await agenteDe(clinica.organization.id);
  // El origen de QA en el agente del taller (como lo cargaría Rocco en la
  // pantalla del agente) y su token del widget. La clínica queda como la
  // Clínica Demo: solo WhatsApp.
  await prisma.agent.update({
    where: { id: agenteDelTaller.id },
    data: { allowedOrigins: [...agenteDelTaller.allowedOrigins, ORIGEN_LOCAL_DEL_WIDGET] },
  });
  const token = await createEmbedToken(taller.organization.id, agenteDelTaller.id);
  // El agente de la Clínica Demo nace apagado y sin nivel (lo elige quien
  // vende la demo): en la Clínica QA se prende con el nivel autónomo, como lo
  // haría Rocco en la pantalla del agente.
  await prisma.agent.update({
    where: { id: agenteDeLaClinica.id },
    data: { isActive: true, participation: "AUTONOMA", participationChosenAt: new Date() },
  });

  const secreto = randomBytes(24).toString("hex");
  const carpeta = ".monitoreo";
  mkdirSync(carpeta, { recursive: true });
  const archivo = join(carpeta, "local.env");
  writeFileSync(
    archivo,
    [
      "# Generado por scripts/monitoreo/prepararLocal.ts. Solo para el Supabase local.",
      "# Para la API local:",
      "QA_API_HABILITADA=true",
      `QA_API_SECRETO_HASH=${hashDelSecretoDeQa(secreto)}`,
      "# Para el simulador:",
      `MONITOREO_API_URL=http://localhost:${process.env.PORT ?? "4000"}`,
      `QA_API_SECRETO=${secreto}`,
      `MONITOREO_ORIGEN_WIDGET=${ORIGEN_LOCAL_DEL_WIDGET}`,
      `MONITOREO_TALLER_AGENTE=${agenteDelTaller.id}`,
      `MONITOREO_TALLER_TOKEN_WIDGET=${token.token}`,
      `MONITOREO_CLINICA_AGENTE=${agenteDeLaClinica.id}`,
      "",
    ].join("\n"),
  );
  console.log(`Listo: Taller QA y Clínica QA locales, configuración en ${archivo}`);
  await prisma.$disconnect();
}

if (require.main === module) {
  void main();
}
