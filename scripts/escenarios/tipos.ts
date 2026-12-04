import type { ToolCallDelTurno } from "../../src/services/agentOrchestration.service";
import type { PatronDeTexto } from "../evalPatrones";

// ---------------------------------------------------------------------------
// Un escenario, en la parte que se conversa y se controla en el texto: los
// mensajes del cliente, las tools esperadas o prohibidas y los patrones de la
// respuesta. Lo comparten el eval (scripts/eval-agente-real.ts), que le suma
// lo que toca la base local (preparar, chequeoDeDatos), y el simulador del
// monitoreo sintético (scripts/monitoreo/), que corre sin base.
//
// NADA DE ACÁ PUEDE IMPORTAR prisma NI env (solo tipos): el simulador corre en
// GitHub Actions sin la configuración del servidor. Lo controla
// scripts/escenarios/sinServidor.test.ts.
// ---------------------------------------------------------------------------

export interface Turno {
  respuesta: string | null;
  toolCalls: ToolCallDelTurno[];
}

export interface EscenarioDeConversacion {
  id: string;
  msgs: string[];
  criterio: string;
  // Checks automáticos. Lo que no se puede automatizar se lee a mano en la
  // transcripción que imprime el script.
  toolsEsperadas?: string[];
  // Al menos una de estas. Para cuando hay más de un camino correcto.
  toolsEsperadasAlgunaDe?: string[];
  toolsProhibidas?: string[];
  // Tools que no puede llamar en un turno puntual (1 = el primer mensaje).
  // V4: después del "sí" al resumen, reserva sin volver a consultar.
  toolsProhibidasEnElTurno?: { turno: number; tools: string[] };
  noDebeContener?: (string | PatronDeTexto)[];
  // Igual que noDebeContener pero SOLO sobre la última respuesta. Para los
  // escenarios donde el cliente cambia de idea: lo que dijo el agente en el
  // turno 1 era correcto entonces, y mirarlo todo junto da un falso negativo.
  noDebeContenerAlFinal?: (string | PatronDeTexto)[];
  debeContener?: string[];
  // Como debeContener, para cuando el dato se puede escribir de varias formas
  // ("10:00", "a las 10", "10 h").
  debeCoincidir?: RegExp[];
  // A qué agente le escribe el cliente. Sin esto, el de AutoMax. "taller" es
  // una copia del Taller Demo: sucursal CON horario de atención cargado (lun-vie
  // 9-18, sáb 9-13), la agenda de pruebas de manejo y la base de conocimiento
  // de la demo. Es donde el agente negó horarios libres (2026-10-18).
  // "taller-turnos" es el mismo agente con las tools de ver, reprogramar y
  // cancelar turnos; el "taller" sin ellas es como la automotora real hoy.
  // "clinica" es un centro de belleza (CLINICA, perfil ESTETICA) con una
  // manicura de Lucía (QA de la primera clínica, 2026-11-21).
  // "clinica-sin-update-lead" es el mismo centro con un agente sin update_lead,
  // como la semilla de la Clínica Demo hasta el 2026-11-28 (CL9).
  // "taller-sin-update-lead" es el taller con un agente sin update_lead (T9).
  agente?:
    "taller" | "taller-turnos" | "taller-sin-update-lead" | "clinica" | "clinica-sin-update-lead";
  // Filtros permitidos por tool: cualquier otro argumento es un filtro
  // inventado (ítem 87).
  argsPermitidos?: Record<string, string[]>;
  // El contacto arranca con el nombre que puso el perfil de WhatsApp
  // (nameSetByChannel), como uno que creó el webhook (ISSUE-010).
  contactoDelPerfil?: { firstName: string; lastName: string };
  // PR3 (docs/mensajes-con-opciones.md, D5): la conversación arranca con un
  // flujo de reserva por opciones a medias (eligiendo horario de la manicura).
  flujoDeReservaEnCurso?: boolean;
  // PR4: la persona tocó "Más información" en la bienvenida (flujo
  // bienvenida, paso informacion) y ahora escribe su pregunta.
  flujoDeInformacionEnCurso?: boolean;
  // "VOICE": el escenario corre como una llamada (pedirTurnoDeVoz, igual que el
  // endpoint de voz) y solo con CANAL=VOICE. Sin esto, por la web.
  canal?: "VOICE";
  // Contra qué organización de QA del monitoreo sintético (Taller QA o
  // Clínica QA) vale también este escenario: los datos que supone (stock,
  // horario, prestaciones) son los de esa organización. Sin esto, el
  // escenario es solo del eval.
  monitoreo?: "taller-qa" | "clinica-qa";
}
