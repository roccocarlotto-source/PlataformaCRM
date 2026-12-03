import { nombreCompleto } from "../../lib/nombreCompleto";
import { tieneModulo, useModulo } from "../../auth/useModulo";
import { esClinica, vocabularioDe } from "../../auth/vocabulario";
import { STATUS_BADGE_VARIANT, STATUS_LABELS } from "../vehicle/labels";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, Users } from "lucide-react";
import { useAuth } from "../../auth/AuthContext";
import { puedeEditarContacto } from "../../auth/permisos";
import { useConfirm } from "../../design-system/useConfirm";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { ActionsMenu } from "../../design-system/ActionsMenu";
import { Avatar } from "../../design-system/Avatar";
import { Badge, type BadgeVariant } from "../../design-system/Badge";
import { DetailList } from "../../design-system/DetailList";
import { EmptyState } from "../../design-system/EmptyState";
import { ErrorState } from "../../design-system/ErrorState";
import { LoadingState } from "../../design-system/LoadingState";
import { Modal } from "../../design-system/Modal";
import { Pagination } from "../../design-system/Pagination";
import { PhoneNumber } from "../../design-system/PhoneNumber";
import { Select } from "../../design-system/Select";
import { SortOrderSelect } from "../../design-system/SortOrderSelect";
import { Table } from "../../design-system/Table";
import { Tabs } from "../../design-system/Tabs";
import { CompanySelect } from "../company/CompanySelect";
import { useOwnerNames } from "../opportunity/relationResolution";
import { useCompaniesByIds } from "./companyResolution";
import { ConsultasSinIdentificarTab } from "./ConsultasSinIdentificarTab";
import { etiquetasDeEtapa, LIFECYCLE_STAGES } from "./labels";
import { useDeleteContact } from "./mutations";
import { useContacts } from "./queries";
import type { ContactSortBy, LifecycleStage, SortOrder, VistaDeContactos } from "./types";

const PAGE_SIZE = 20;

// Las dos pestañas (ítem 184). La elegida va en la URL (?vista=consultas)
// para que se pueda enlazar, volver atrás y medir en el chequeo de desborde
// móvil; cualquier otro valor, o ninguno, es Clientes. La primera se llama
// como el contacto del rubro (Clientes / Pacientes, docs/rubros.md §3.1).
function vistas(contactosTitulo: string): { value: VistaDeContactos; label: string }[] {
  return [
    { value: "clientes", label: contactosTitulo },
    { value: "consultas", label: "Consultas sin identificar" },
  ];
}

function vistaDeLaUrl(valor: string | null): VistaDeContactos {
  return valor === "consultas" ? "consultas" : "clientes";
}

// Mapeo cerrado decidido en la Fase 1 del rediseño (ver design-system/Badge.tsx):
// lifecycleStage es un enum fijo sin campo de color en el schema, así que el
// color lo decide este consumidor y no el componente. El TEXTO del badge sale
// de LIFECYCLE_STAGE_LABELS (labels.ts); acá solo el color.
const LIFECYCLE_BADGE_VARIANT: Record<LifecycleStage, BadgeVariant> = {
  LEAD: "neutral",
  MQL: "neutral",
  SQL: "info",
  CUSTOMER: "success",
  CHURNED: "danger",
};

export function ContactListPage() {
  const confirm = useConfirm();
  const { me } = useAuth();
  // Ocultar acciones de escritura para no-ADMIN es cortesía de UX: la
  // autorización real la sigue aplicando authorize("ADMIN") en el backend.
  //
  // La columna Asignado usa este MISMO booleano, y ahí no es solo cortesía:
  // resolver un ownerId a nombre necesita GET /api/users, que es ADMIN-only.
  const isAdmin = me?.role === "ADMIN";
  // Rubros (docs/rubros.md §3.1): los textos del contacto, y sin vehículo de
  // interés donde no hay stock (una clínica).
  const vocabulario = vocabularioDe(me);
  // UX-01: en una clínica, la pantalla habla de pacientes (como el menú y la
  // pestaña). En una automotora sigue diciendo "Contactos", como su menú.
  const clinica = esClinica(me);
  const contacto = clinica ? vocabulario.contacto.singular : "contacto";
  const contactos = clinica ? vocabulario.contacto.plural : "contactos";
  const titulo = clinica ? vocabulario.contacto.pluralTitulo : "Contactos";
  const etiquetaDeEtapa = etiquetasDeEtapa(vocabulario.contacto);
  const conStock = tieneModulo(me, "stock");

  const [searchParams, setSearchParams] = useSearchParams();
  const vista = vistaDeLaUrl(searchParams.get("vista"));

  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [lifecycleStage, setLifecycleStage] = useState<LifecycleStage | "">("");
  const [companyId, setCompanyId] = useState<string | undefined>(undefined);
  const [sortBy, setSortBy] = useState<ContactSortBy>("createdAt");
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc");
  // Id de la fila cuyo pop up "Ver detalle" está abierto (§28). Estado local y
  // no una ruta: el detalle no tiene URL propia, decisión tomada en el ítem.
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);

  // vista=clientes deja afuera las consultas sin identificar (ítem 184). Con
  // la otra pestaña abierta esta query no se dispara: la pestaña tiene la
  // suya.
  const contactsQuery = useContacts(
    {
      page,
      pageSize: PAGE_SIZE,
      search: search || undefined,
      lifecycleStage: lifecycleStage || undefined,
      companyId,
      vista: "clientes",
      sortBy,
      sortOrder,
    },
    { enabled: vista === "clientes" },
  );

  // Solo los companyId de los Contacts visibles en esta página — nunca
  // "todas las Companies". Deduplicado dentro de useCompaniesByIds.
  const visibleCompanyIds = useMemo(() => {
    if (!contactsQuery.data) return [];
    return contactsQuery.data.data
      .map((contact) => contact.companyId)
      .filter((id): id is string => id !== null);
  }, [contactsQuery.data]);

  // Ediciones (docs/ediciones.md §2.2): sin el módulo empresas no se muestra
  // ni se pide nada de empresas (darían 403).
  const tieneEmpresas = useModulo("empresas");
  const companyResolution = useCompaniesByIds(tieneEmpresas ? visibleCompanyIds : []);

  // useOwnerNames vive en features/opportunity/relationResolution.ts y se importa
  // desde acá tal cual, sin relocalizarlo a un módulo "compartido": ya existe
  // precedente de import cross-feature en ese mismo archivo, que re-exporta
  // useCompaniesByIds desde features/contact/. Mover el hook sería una
  // refactorización que este cambio no necesita.
  //
  // El booleano gatea el fetch por completo: GET /api/users es ADMIN-only
  // (user.routes.ts), así que para un USER la request nunca se dispara y no hay
  // un 403 que atrapar.
  const ownerNames = useOwnerNames(isAdmin);

  // ownerId es nullable acá (a diferencia de Opportunity), así que el guard
  // no es defensivo de más: sin él, un owner sin asignar entraría a
  // byId.get(null). Sin dueño y dueño que no se pudo resolver muestran lo
  // mismo — "—" —, y es correcto: para quien lee, las dos cosas son "no hay
  // nombre que mostrar acá". Compartido por la columna Asignado y el
  // detalle.
  function nombreDeAsignado(ownerId: string | null): string | null {
    return ownerId ? (ownerNames.byId.get(ownerId) ?? null) : null;
  }

  // Empresa: sin companyId no hay nada que mostrar; con uno que no se pudo
  // resolver, el guión. Compartido por la columna Empresa y el detalle.
  function nombreDeEmpresa(companyId: string | null): string {
    return companyId ? (companyResolution.byId.get(companyId)?.name ?? "—") : "";
  }

  // La fila del detalle sale del array ya cargado, sin un GET aparte: el
  // listado trae el objeto Contact completo (§28). Si la fila desaparece
  // (se eliminó, cambió la página) el pop up se cierra solo.
  const detalle = contactsQuery.data?.data.find((contact) => contact.id === detalleAbierto);

  const deleteContactMutation = useDeleteContact();

  async function handleDelete(id: string) {
    if (!(await confirm(`¿Eliminar este ${contacto}?`, { confirmLabel: "Eliminar", danger: true })))
      return;
    deleteContactMutation.mutate(id);
  }

  return (
    <div>
      <PageHeader
        help={AYUDA.contactos}
        title={titulo}
        actions={
          <Link to="/contacts/new" className="ds-link-button">
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            {`Nuevo ${contacto}`}
          </Link>
        }
      />

      <Tabs
        label={`Vistas de ${contactos}`}
        value={vista}
        options={vistas(vocabulario.contacto.pluralTitulo)}
        onChange={(nueva) => {
          setSearchParams(nueva === "clientes" ? {} : { vista: nueva });
        }}
      />

      {vista === "consultas" ? <ConsultasSinIdentificarTab /> : null}

      {/* Filtros inline, mismo patrón que CompanyListPage. El diseño los
          colapsa detrás de un botón "Filtrar"; ese panel es un patrón de
          interacción nuevo que no existe en ningún módulo y queda fuera de
          esta migración a propósito. */}
      {vista === "clientes" ? (
        <div className="ds-list-card">
          <h2 className="ds-filters-title">Filtros</h2>
          <div className="ds-filters">
            <label>
              {/* Solo para lectores de pantalla: el placeholder ya dice "Buscar…" y el
                rótulo visible lo repetía (docs/frontend-cambios-pendientes.md §4.b). */}
              <span className="ds-sr-only">Buscar</span>
              <input
                type="search"
                placeholder="Buscar por nombre, email o teléfono"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
              />
            </label>
            <Select
              label="Etapa"
              value={lifecycleStage}
              options={LIFECYCLE_STAGES.map((stage) => ({
                value: stage,
                label: etiquetaDeEtapa[stage],
              }))}
              emptyOption={{ label: "Todas" }}
              onChange={(value) => {
                setLifecycleStage(value);
                setPage(1);
              }}
            />
            {tieneEmpresas ? (
              <CompanySelect
                id="contact-filter-company"
                label="Empresa"
                value={companyId}
                onChange={(id) => {
                  setCompanyId(id);
                  setPage(1);
                }}
                // Limpiar el filtro es seguro acá: es estado local del listado,
                // sin ninguna implicancia de "limpiar a null" contra el backend
                // (a diferencia de ContactFormPage).
                onClear={() => {
                  setCompanyId(undefined);
                  setPage(1);
                }}
                clearLabel="Quitar filtro de empresa"
              />
            ) : null}
            <Select
              label="Ordenar por"
              value={sortBy}
              options={[
                { value: "createdAt", label: "Fecha de creación" },
                { value: "firstName", label: "Nombre" },
                { value: "lastName", label: "Apellido" },
                { value: "lifecycleStage", label: "Etapa" },
              ]}
              onChange={(value) => {
                if (value) setSortBy(value);
              }}
            />
            <SortOrderSelect value={sortOrder} onChange={setSortOrder} />
          </div>

          {contactsQuery.isLoading ? <LoadingState variant="rows" /> : null}

          {contactsQuery.isError ? (
            <ErrorState>
              No pudimos cargar los {contactos}
              {contactsQuery.error instanceof Error ? `: ${contactsQuery.error.message}` : "."}
            </ErrorState>
          ) : null}

          {deleteContactMutation.isError ? (
            <ErrorState>
              No pudimos eliminar el {contacto}
              {deleteContactMutation.error instanceof Error
                ? `: ${deleteContactMutation.error.message}`
                : "."}
            </ErrorState>
          ) : null}

          {contactsQuery.isSuccess && contactsQuery.data.data.length === 0 ? (
            <EmptyState title={`No hay ${contactos} para mostrar`} icon={Users} />
          ) : null}

          {/* Columnas en el orden de la pantalla "Contactos" del diseño. Teléfono
          y Origen ya existían en Contact y en el formulario; solo faltaban en
          el listado. Los tests ubican celdas por el texto de su <th>, no por
          índice, así que reordenar no los rompe. */}
          {contactsQuery.isSuccess && contactsQuery.data.data.length > 0 ? (
            <Table accionesFijas>
              <thead>
                <tr>
                  <th>Nombre</th>
                  {tieneEmpresas ? <th>Empresa</th> : null}
                  <th>Email</th>
                  <th>Teléfono</th>
                  <th>Etapa</th>
                  <th>Origen</th>
                  {isAdmin ? <th>Asignado</th> : null}
                  <th>Acciones</th>
                </tr>
              </thead>
              <tbody>
                {contactsQuery.data.data.map((contact) => {
                  const fullName = nombreCompleto(contact);
                  // Sin nombre no hay avatar: un círculo con "—" adentro no
                  // representa a nadie.
                  const ownerName = nombreDeAsignado(contact.ownerId);
                  return (
                    <tr key={contact.id}>
                      <td>
                        {/* decorative: el nombre completo ya está al lado, el
                        avatar no tiene que anunciarse dos veces.
                        El nombre abre la ficha, para TODOS los roles: quien
                        no puede editarlo (D2) la ve en solo lectura, que es
                        lo que ya hace ContactFormPage. Es un link en el
                        nombre y no un onClick en la fila: se tabula, se abre
                        en otra pestaña y no pelea con seleccionar el email o
                        el teléfono para copiarlos. */}
                        <span className="ds-person">
                          <Avatar name={fullName} size="sm" decorative />
                          <Link to={`/contacts/${contact.id}/edit`}>{fullName}</Link>
                        </span>
                      </td>
                      {tieneEmpresas ? <td>{nombreDeEmpresa(contact.companyId)}</td> : null}
                      <td>{contact.email ?? ""}</td>
                      <td>
                        <PhoneNumber value={contact.phone} />
                      </td>
                      <td>
                        <Badge variant={LIFECYCLE_BADGE_VARIANT[contact.lifecycleStage]}>
                          {etiquetaDeEtapa[contact.lifecycleStage]}
                        </Badge>
                      </td>
                      <td>{contact.source ?? ""}</td>
                      {isAdmin ? (
                        <td>
                          {ownerName ? (
                            <span className="ds-person">
                              <Avatar name={ownerName} size="sm" decorative />
                              <span>{ownerName}</span>
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                      ) : null}
                      <td>
                        <ActionsMenu
                          actions={[
                            // Primero "Ver detalle": la acción de consulta,
                            // antes que las de escritura (§28).
                            {
                              label: "Ver detalle",
                              onClick: () => setDetalleAbierto(contact.id),
                            },
                            // D2: editar, quien lo tiene asignado o un ADMIN;
                            // eliminar, solo un ADMIN.
                            ...(puedeEditarContacto(me, contact)
                              ? [{ label: "Editar", to: `/contacts/${contact.id}/edit` }]
                              : []),
                            ...(isAdmin
                              ? [
                                  {
                                    label: "Eliminar",
                                    onClick: () => handleDelete(contact.id),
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

          {contactsQuery.isSuccess ? (
            <Pagination
              page={page}
              totalPages={contactsQuery.data.pagination.totalPages}
              onPrevious={() => setPage((current) => current - 1)}
              onNext={() => setPage((current) => current + 1)}
            />
          ) : null}
        </div>
      ) : null}

      {/* Los mismos campos que ContactFormPage, en solo lectura, con la
          empresa, la etapa (mismo Badge) y el asignado resueltos igual que
          en sus columnas. */}
      {detalle ? (
        <Modal
          variant="dialog"
          title={`Detalle del ${contacto}`}
          onClose={() => setDetalleAbierto(null)}
        >
          <DetailList
            sections={[
              {
                items: [
                  { label: "Nombre", value: detalle.firstName },
                  { label: "Apellido", value: detalle.lastName },
                  { label: "Email", value: detalle.email },
                  { label: "Teléfono", value: detalle.phone },
                  ...(tieneEmpresas
                    ? [{ label: "Empresa", value: nombreDeEmpresa(detalle.companyId) }]
                    : []),
                  // Puesto solo con empresa, como en el formulario.
                  ...(tieneEmpresas && detalle.companyId
                    ? [{ label: "Puesto", value: detalle.jobTitle }]
                    : []),
                  { label: "Fuente", value: detalle.source },
                  {
                    label: "Etapa",
                    value: (
                      <Badge variant={LIFECYCLE_BADGE_VARIANT[detalle.lifecycleStage]}>
                        {etiquetaDeEtapa[detalle.lifecycleStage]}
                      </Badge>
                    ),
                  },
                  { label: "Asignado", value: nombreDeAsignado(detalle.ownerId) },
                  ...(conStock
                    ? [
                        {
                          label: "Vehículo de interés",
                          value: detalle.vehicleOfInterest ? (
                            <>
                              {[
                                detalle.vehicleOfInterest.make,
                                detalle.vehicleOfInterest.model,
                                String(detalle.vehicleOfInterest.year),
                                detalle.vehicleOfInterest.trim,
                              ]
                                .filter(Boolean)
                                .join(" ")}{" "}
                              <Badge
                                variant={STATUS_BADGE_VARIANT[detalle.vehicleOfInterest.status]}
                              >
                                {STATUS_LABELS[detalle.vehicleOfInterest.status]}
                              </Badge>
                              {detalle.vehicleOfInterest.deletedAt
                                ? " · dada de baja del stock"
                                : null}
                            </>
                          ) : null,
                        },
                      ]
                    : []),
                ],
              },
            ]}
          />
        </Modal>
      ) : null}
    </div>
  );
}
