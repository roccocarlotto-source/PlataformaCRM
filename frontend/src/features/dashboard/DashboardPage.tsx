import { ResumenDelTallerEnElInicio } from "../servicios/ResumenDelTallerEnElInicio";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { useState } from "react";
import { useAuth } from "../../auth/AuthContext";
import { esClinica } from "../../auth/vocabulario";
import { tieneModulo } from "../../auth/useModulo";
import { AtencionKpiCards } from "./AtencionKpiCards";
import type { OpportunityRevenueGranularity } from "../opportunity/types";
import { VehicleSummaryCards } from "../vehicle/VehicleSummaryCards";
import { ActivityFeed } from "./ActivityFeed";
import { HoyEnLaClinica } from "./HoyEnLaClinica";
import { OpportunityKpiCards } from "./OpportunityKpiCards";
import { PeriodToggle } from "./PeriodToggle";
import { PipelineStageSummary } from "./PipelineStageSummary";
import { QuickActions } from "./QuickActions";
import { RecentDealsTable } from "./RecentDealsTable";
import { RevenueByMonthChart } from "./RevenueByMonthChart";
import { TopDealsList } from "./TopDealsList";

// Reemplaza a HomePlaceholder en "/" (ver router.tsx) — vive detrás de
// ProtectedRoute + AppLayout, igual que el placeholder que reemplaza. Cada
// sección es un componente independiente con su propio query: una que
// falla no bloquea a las demás (degradación por sección, ver informe de
// diseño de M8).
//
// Layout (§30 de docs/frontend-cambios-pendientes.md, la distribución del
// dashboard de referencia): KPIs de stock arriba de todo (Fase 3b del módulo
// de vehículos, mismo componente que encabeza el listado de stock), la fila
// de KPI comerciales con su variación, el gráfico de ingresos a todo el
// ancho, oportunidades recientes + mayores abiertas lado a
// lado, pipeline + actividad reciente lado a lado (las parejas colapsan a
// una columna en pantallas angostas, ver .ds-card-grid), acciones rápidas al
// pie. Los montos salen de GET /opportunities/dashboard-summary, el agregado
// que M8 no tenía.
//
// Desde el §35 esta página es dueña de UN estado: el período elegido. Nació en
// la tarjeta del gráfico (§33), donde cambiaba solo esa serie; ahora vive
// arriba, junto al <h1>, porque gobierna también la fila de KPIs. Baja por
// prop a los tres componentes que lo necesitan en vez de por contexto: son
// hermanos directos, y un contexto para un dato que cruza un solo nivel es
// ceremonia.
//
// Los números grandes de las dos filas de arriba (stock y KPI comerciales)
// cuentan desde 0 al entrar, solo en la primera carga (§37): el stock lo pide
// con `countUp` porque fuera del Dashboard no anima, y OpportunityKpiCards
// se encarga de no volver a contar al cambiar de período.
//
// Lo que el selector NO toca: las cards de stock (inventario actual), que no
// miran el resumen comercial. La otra excepción del §35, "Valor del pipeline",
// dejó de existir en el §36 — el embudo de Oportunidades ya muestra ese total
// por pipeline y multi-moneda.
export function DashboardPage() {
  const [granularity, setGranularity] = useState<OpportunityRevenueGranularity>("month");
  // Ediciones (docs/ediciones.md §6.4): sin el módulo dashboard_comercial
  // (ESENCIAL), las tarjetas de atención reemplazan a todo lo que sale de
  // oportunidades. Sin `modulos` (un backend anterior), el de siempre.
  const { me } = useAuth();
  const comercial = me?.modulos === undefined || me.modulos.includes("dashboard_comercial");
  // Rubros (docs/rubros.md §2, R17): una clínica no tiene stock, y sus
  // tarjetas darían 403.
  const conStock = tieneModulo(me, "stock");
  // S11 (docs/servicios.md §4.7): el bloque del taller, SOLO con el módulo
  // Servicios. Sin él no se monta: el inicio de antes, igual.
  const conTaller = tieneModulo(me, "servicios");
  // UX-03 (decisión de Rocco del 2026-12-03): en una clínica la página se
  // llama "Inicio" y, para ADMIN y Recepción, arranca con "Hoy" (qué hacer
  // hoy). Una automotora no cambia.
  const clinica = esClinica(me);
  const hoy =
    clinica && (me?.role === "ADMIN" || me?.role === "RECEPCION") ? <HoyEnLaClinica /> : null;

  // La misma clase que los listados para "título + acción a la derecha"
  // (CompanyListPage y el resto): el selector es un control de página.
  const encabezado = (
    <PageHeader
      help={AYUDA.dashboard}
      title={clinica ? "Inicio" : "Dashboard"}
      actions={<PeriodToggle value={granularity} onChange={setGranularity} />}
    />
  );

  // ESENCIAL: ni se montan los componentes que leen oportunidades (darían 403).
  if (!comercial) {
    return (
      <div>
        {encabezado}
        <div className="ds-stack">
          {hoy}
          {conStock ? <VehicleSummaryCards countUp /> : null}
          {conTaller ? <ResumenDelTallerEnElInicio /> : null}
          <AtencionKpiCards granularity={granularity} clinica={clinica} />
          <ActivityFeed />
        </div>
      </div>
    );
  }

  return (
    <div>
      {encabezado}
      <div className="ds-stack">
        {hoy}
        <VehicleSummaryCards countUp />
        {conTaller ? <ResumenDelTallerEnElInicio /> : null}
        <OpportunityKpiCards granularity={granularity} />
        <RevenueByMonthChart granularity={granularity} />
        <div className="ds-card-grid">
          <RecentDealsTable />
          <TopDealsList granularity={granularity} />
        </div>
        <div className="ds-card-grid">
          <PipelineStageSummary />
          <ActivityFeed />
        </div>
        <QuickActions />
      </div>
    </div>
  );
}
