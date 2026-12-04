import { useState } from "react";
import { Link } from "react-router-dom";
import { Car, Plus } from "lucide-react";
import { useAuth } from "../../auth/AuthContext";
import { useConfirm } from "../../design-system/useConfirm";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { ActionsMenu } from "../../design-system/ActionsMenu";
import { Avatar } from "../../design-system/Avatar";
import { Badge } from "../../design-system/Badge";
import { EmptyState } from "../../design-system/EmptyState";
import { ErrorState } from "../../design-system/ErrorState";
import { LoadingState } from "../../design-system/LoadingState";
import { Modal } from "../../design-system/Modal";
import { MultiSelect } from "../../design-system/MultiSelect";
import { Pagination } from "../../design-system/Pagination";
import { Select } from "../../design-system/Select";
import { SortOrderSelect } from "../../design-system/SortOrderSelect";
import { Table } from "../../design-system/Table";
import { BranchSelect } from "../branch/BranchSelect";
import { useOwnerNames } from "../opportunity/relationResolution";
import { useOrganizationSettings } from "../organization/queries";
import { AvisoSinMonedaLocal } from "../organization/AvisoSinMonedaLocal";
import { monedaLocalDe, priceCell, unitTitle } from "./format";
import { CONDITION_LABELS, STATUS_BADGE_VARIANT, STATUS_LABELS } from "./labels";
import { useDeleteVehicle } from "./mutations";
import { useVehicles } from "./queries";
import type { VehicleCondition, VehicleSortBy, VehicleStatus, SortOrder } from "./types";
import { VehicleDetail } from "./VehicleDetail";
import { VehicleSummaryCards } from "./VehicleSummaryCards";

const PAGE_SIZE = 20;

// Opciones del filtro Estado, en el orden del enum; MultiSelect devuelve la
// selección en ese mismo orden.
const STATUS_OPTIONS = (Object.keys(STATUS_LABELS) as VehicleStatus[]).map((status) => ({
  value: status,
  label: STATUS_LABELS[status],
}));

// Listado de stock (Fase 3a del módulo de vehículos; la columna Foto y la
// unidad/precio compartidos con VehicleSelect en format.ts son de la 3b).
// Columna Unidad: unitTitle en una línea, el código interno chico debajo
// (ds-cell-caption). Plantilla:
// CompanyListPage. Lo que NO tiene, y por qué:
//   - "Reservar/Liberar" por fila: el estado de una unidad vinculada a una
//     Oportunidad lo controla ese vínculo (Fase 2c,
//     setVehicleStatusForOpportunityLink); un PATCH de status al lado
//     confundiría cuál de los dos caminos manda. Un cambio manual se hace
//     desde la ficha (sección Comercial).
//   - "Exportar" y selección múltiple: sin contraparte en el backend.
export function VehicleListPage() {
  const confirm = useConfirm();
  const { me } = useAuth();
  // Cortesía de UX: la autorización real es authorize("ADMIN") en el backend.
  // Igual que en CompanyListPage, el mismo booleano gatea la columna del
  // vendedor: resolver assignedSalespersonId a nombre necesita GET /api/users,
  // que es ADMIN-only.
  const isAdmin = me?.role === "ADMIN";

  const [page, setPage] = useState(1);
  const [branchId, setBranchId] = useState("");
  const [statuses, setStatuses] = useState<VehicleStatus[]>([]);
  const [condition, setCondition] = useState<VehicleCondition | "">("");
  const [make, setMake] = useState("");
  const [model, setModel] = useState("");
  const [minPriceUsd, setMinPriceUsd] = useState("");
  const [maxPriceUsd, setMaxPriceUsd] = useState("");
  const [consignmentOnly, setConsignmentOnly] = useState(false);
  // Ítem 158 de docs/matriz-de-datos-crm.md: "Visible en el listado" no hacía
  // nada. Ahora las unidades marcadas como no visibles (en el taller,
  // prestadas) salen de esta vista por defecto, y el tilde las vuelve a mostrar.
  const [showHidden, setShowHidden] = useState(false);
  const [sortBy, setSortBy] = useState<VehicleSortBy>("createdAt");
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc");
  // Id de la fila cuyo pop up "Ver detalle" está abierto (§28). Estado local y
  // no una ruta: el detalle no tiene URL propia, decisión tomada en el ítem.
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);

  // La moneda del precio local, para las unidades publicadas solo en esa
  // moneda. Si la organización no cargó, el precio sale con la etiqueta
  // genérica: no bloquea el listado.
  const organizacion = useOrganizationSettings().data;
  const monedaLocal = monedaLocalDe(organizacion);
  // Cómo se escribe la moneda local ("$U"), para los rótulos del detalle.
  const simboloLocal = organizacion?.monedaLocal?.simbolo ?? null;
  // Sin moneda local configurada, el agente no da precios en pesos: se avisa
  // (recién con la configuración cargada, para no mostrarlo de paso).
  const sinMonedaLocal = organizacion !== undefined && organizacion.monedaLocal === null;
  const vehiclesQuery = useVehicles({
    page,
    pageSize: PAGE_SIZE,
    branchId: branchId || undefined,
    status: statuses.length > 0 ? statuses : undefined,
    condition: condition || undefined,
    make: make || undefined,
    model: model || undefined,
    minPriceUsd: minPriceUsd ? Number(minPriceUsd) : undefined,
    maxPriceUsd: maxPriceUsd ? Number(maxPriceUsd) : undefined,
    consignmentOnly: consignmentOnly || undefined,
    onlyVisible: showHidden ? undefined : true,
    sortBy,
    sortOrder,
  });

  const salespersonNames = useOwnerNames(isAdmin);
  const deleteVehicleMutation = useDeleteVehicle();

  // Sin vendedor y vendedor que no se pudo resolver muestran lo mismo, "—"
  // (mismo criterio que la columna Owner de CompanyListPage). Compartido por
  // la columna Vendedor y el detalle.
  function nombreDeVendedor(assignedSalespersonId: string | null): string | null {
    return assignedSalespersonId
      ? (salespersonNames.byId.get(assignedSalespersonId) ?? null)
      : null;
  }

  // La fila del detalle sale del array ya cargado, sin un GET aparte: el
  // listado trae el Vehicle completo más la portada (VehicleListItem, §28).
  // Si la fila desaparece (se dio de baja, cambió la página) el pop up se
  // cierra solo.
  const detalle = vehiclesQuery.data?.data.find((vehicle) => vehicle.id === detalleAbierto);

  async function handleDelete(id: string) {
    if (!(await confirm("¿Eliminar esta unidad?", { confirmLabel: "Eliminar", danger: true })))
      return;
    deleteVehicleMutation.mutate(id);
  }

  return (
    <div>
      <PageHeader
        help={AYUDA.stock}
        title="Stock de vehículos"
        actions={
          isAdmin ? (
            <Link to="/vehicles/new" className="ds-link-button">
              <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
              Nueva unidad
            </Link>
          ) : null
        }
      />

      {sinMonedaLocal ? <AvisoSinMonedaLocal /> : null}

      <VehicleSummaryCards />

      <div className="ds-list-card">
        {/* Cada filtro resetea page a 1, como en CompanyListPage. El estado es
            multi-selección (statusListSchema del backend acepta la query
            repetida) y va en un MultiSelect y no en un <select multiple>: el
            nativo se renderiza como una lista siempre abierta y desentonaba
            con los demás filtros de la fila (docs/frontend-cambios-pendientes.md
            §1). Lo que se puede filtrar no cambió. */}
        <h2 className="ds-filters-title">Filtros</h2>
        <div className="ds-filters">
          <BranchSelect
            id="vehicle-filter-branch"
            label="Sucursal"
            value={branchId || undefined}
            onChange={(value) => {
              setBranchId(value);
              setPage(1);
            }}
            emptyOptionLabel="Todas"
          />
          <MultiSelect
            id="vehicle-filter-status"
            label="Estado"
            options={STATUS_OPTIONS}
            value={statuses}
            onChange={(value) => {
              setStatuses(value);
              setPage(1);
            }}
          />
          <Select
            label="Condición"
            value={condition}
            options={[
              { value: "NEW", label: CONDITION_LABELS.NEW },
              { value: "USED", label: CONDITION_LABELS.USED },
            ]}
            emptyOption={{ label: "Todas" }}
            onChange={(value) => {
              setCondition(value);
              setPage(1);
            }}
          />
          <label>
            Marca
            <input
              type="text"
              value={make}
              onChange={(event) => {
                setMake(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            Modelo
            <input
              type="text"
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            Precio mín. (USD)
            <input
              type="number"
              min={0}
              value={minPriceUsd}
              onChange={(event) => {
                setMinPriceUsd(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            Precio máx. (USD)
            <input
              type="number"
              min={0}
              value={maxPriceUsd}
              onChange={(event) => {
                setMaxPriceUsd(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={consignmentOnly}
              onChange={(event) => {
                setConsignmentOnly(event.target.checked);
                setPage(1);
              }}
            />
            Solo consignación
          </label>
          <label>
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(event) => {
                setShowHidden(event.target.checked);
                setPage(1);
              }}
            />
            Mostrar ocultas
          </label>
          <Select
            label="Ordenar por"
            value={sortBy}
            options={[
              { value: "createdAt", label: "Fecha de alta" },
              { value: "priceListUsd", label: "Precio (USD)" },
              { value: "stockEnteredAt", label: "Ingreso al stock" },
            ]}
            onChange={(value) => {
              if (value) setSortBy(value);
            }}
          />
          <SortOrderSelect value={sortOrder} onChange={setSortOrder} />
        </div>

        {vehiclesQuery.isLoading ? <LoadingState variant="rows" /> : null}

        {vehiclesQuery.isError ? (
          <ErrorState>
            No pudimos cargar el stock
            {vehiclesQuery.error instanceof Error ? `: ${vehiclesQuery.error.message}` : "."}
          </ErrorState>
        ) : null}

        {deleteVehicleMutation.isError ? (
          <ErrorState>
            No pudimos eliminar la unidad
            {deleteVehicleMutation.error instanceof Error
              ? `: ${deleteVehicleMutation.error.message}`
              : "."}
          </ErrorState>
        ) : null}

        {vehiclesQuery.isSuccess && vehiclesQuery.data.data.length === 0 ? (
          <EmptyState title="No hay unidades para mostrar" icon={Car} />
        ) : null}

        {vehiclesQuery.isSuccess && vehiclesQuery.data.data.length > 0 ? (
          <Table accionesFijas>
            <thead>
              <tr>
                <th>Foto</th>
                <th>Unidad</th>
                <th>Precio</th>
                <th>Estado</th>
                {isAdmin ? <th>Vendedor</th> : null}
                <th>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {vehiclesQuery.data.data.map((vehicle) => {
                // Sin nombre no hay avatar: un círculo con "—" adentro no
                // representa a nadie.
                const salespersonName = nombreDeVendedor(vehicle.assignedSalespersonId);
                return (
                  <tr key={vehicle.id}>
                    {/* La portada viene resuelta en lote con el listado
                        (coverPhotoUrl, Fase 3b); null es "sin fotos" o un
                        objeto que no se pudo firmar, y las dos se ven igual:
                        un placeholder, no una imagen rota. alt vacío: la
                        columna Unidad ya nombra la fila. */}
                    <td>
                      {vehicle.coverPhotoUrl ? (
                        <img src={vehicle.coverPhotoUrl} alt="" className="ds-thumb" />
                      ) : (
                        <span className="ds-thumb ds-thumb--empty" role="img" aria-label="Sin foto">
                          <Car size={20} strokeWidth={1.5} aria-hidden="true" />
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="ds-cell-stack">
                        <span className="ds-cell-primary">{unitTitle(vehicle)}</span>
                        <span className="ds-cell-caption">{vehicle.internalCode}</span>
                      </span>
                    </td>
                    <td>{priceCell(vehicle, monedaLocal)}</td>
                    <td>
                      <Badge variant={STATUS_BADGE_VARIANT[vehicle.status]}>
                        {STATUS_LABELS[vehicle.status]}
                      </Badge>
                    </td>
                    {isAdmin ? (
                      <td>
                        {salespersonName ? (
                          <span className="ds-person">
                            <Avatar name={salespersonName} size="sm" decorative />
                            <span>{salespersonName}</span>
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                    ) : null}
                    {/* F-02 (docs-privados/auditoria-2026-09-24-punta-a-punta.md,
                        local): decisión de Rocco — el vendedor (USER) ve la
                        ficha completa, incluidos el costo de adquisición y el
                        precio mínimo aceptable, igual que un ADMIN. Para él
                        la única acción es "Ver detalle"; editar y borrar
                        siguen siendo del ADMIN. El agente de IA nunca ve esos
                        dos campos (search_vehicles y la base de conocimiento
                        los excluyen). */}
                    <td>
                      <ActionsMenu
                        actions={[
                          // Primero "Ver detalle": la acción de consulta,
                          // antes que las de escritura (§28).
                          {
                            label: "Ver detalle",
                            onClick: () => setDetalleAbierto(vehicle.id),
                          },
                          ...(isAdmin
                            ? [
                                { label: "Editar", to: `/vehicles/${vehicle.id}/edit` },
                                {
                                  label: "Eliminar",
                                  onClick: () => handleDelete(vehicle.id),
                                  destructive: true,
                                },
                              ]
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ) : null}

        {vehiclesQuery.isSuccess ? (
          <Pagination
            page={page}
            totalPages={vehiclesQuery.data.pagination.totalPages}
            onPrevious={() => setPage((current) => current - 1)}
            onNext={() => setPage((current) => current + 1)}
          />
        ) : null}
      </div>

      {/* La ficha completa en solo lectura, con las secciones del formulario
          (VehicleDetail.tsx). */}
      {detalle ? (
        <Modal
          variant="dialog"
          title="Detalle de la unidad"
          onClose={() => setDetalleAbierto(null)}
        >
          <VehicleDetail
            vehicle={detalle}
            salespersonName={nombreDeVendedor(detalle.assignedSalespersonId)}
            simboloLocal={simboloLocal}
          />
        </Modal>
      ) : null}
    </div>
  );
}
