import { useMemo, useState } from "react";
import { UserCog } from "lucide-react";
import { useAuth, type RoleName } from "../../auth/AuthContext";
import { useConfirm } from "../../design-system/useConfirm";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { ActionsMenu } from "../../design-system/ActionsMenu";
import { Badge } from "../../design-system/Badge";
import { DetailList } from "../../design-system/DetailList";
import { formatDateTime } from "../../design-system/detailFormat";
import { EmptyState } from "../../design-system/EmptyState";
import { ErrorState } from "../../design-system/ErrorState";
import { LoadingState } from "../../design-system/LoadingState";
import { Modal } from "../../design-system/Modal";
import { Pagination } from "../../design-system/Pagination";
import { Select } from "../../design-system/Select";
import { SortOrderSelect } from "../../design-system/SortOrderSelect";
import { Table } from "../../design-system/Table";
import { useDeleteUser, useUpdateUser } from "./mutations";
import { useUsers } from "./queries";
import type { User, UserSortBy, SortOrder } from "./types";
import { esRolAsignable, roleLabel, rolesAsignables } from "./roles";
import { SedesDelUsuarioDialog } from "../clinica/SedesDelUsuarioDialog";
import { NombreDelUsuarioDialog } from "./NombreDelUsuarioDialog";

const PAGE_SIZE = 20;

// Sin GET /api/users/:id (ver api.ts) — no hay ruta de edición propia. Cada
// fila edita isActive/role en línea, directo sobre la mutation, sin un
// "Guardar" separado: son los únicos dos campos editables reales
// (UpdateUserInput), proporcional no construir un formulario/ruta aparte
// para eso.
//
// Restyle con criterio propio (sin export de referencia para esta pantalla):
// mismas piezas que PipelineListPage y QrListPage — Badge para el estado,
// ActionsMenu (menú de 3 puntos) para las acciones, ErrorState para los errores
// por fila. Los textos, los nombres accesibles y las condiciones (fila
// propia sin controles, errores scopeados por fila) no cambian.
// El estado del pop up "Ver detalle" (§28) vive en UserListPage, que es
// quien lo renderiza —uno solo para toda la tabla—; la fila solo avisa.
function UserRow({
  user,
  isSelf,
  roles,
  esClinica,
  onVerDetalle,
}: {
  user: User;
  isSelf: boolean;
  // R20: en una clínica, la columna Sedes y su edición. Una automotora no ve
  // ningún cambio.
  esClinica: boolean;
  // Los roles del rubro (R12): los que se pueden asignar.
  roles: readonly RoleName[];
  onVerDetalle: () => void;
}) {
  const confirm = useConfirm();
  const updateUserMutation = useUpdateUser(user.id);
  const deleteUserMutation = useDeleteUser();
  // R20: el diálogo de sedes, para editarlas o al pasar a alguien a Recepción.
  const [sedesAbiertas, setSedesAbiertas] = useState<null | "editar" | "pasar">(null);
  const [nombreAbierto, setNombreAbierto] = useState(false);
  const esRecepcion = user.role.name === "RECEPCION";

  function handleRoleChange(role: RoleName) {
    if (role === user.role.name) return;
    // Una Recepción de clínica no existe sin sedes: se eligen antes de cambiar
    // el rol, y van en el mismo PATCH.
    if (esClinica && role === "RECEPCION") {
      setSedesAbiertas("pasar");
      return;
    }
    updateUserMutation.mutate({ role });
  }

  // Ítem 180: la única forma de que un ADMIN habilite a un USER a usar el
  // agente interno. Mismo PATCH en línea que rol y estado, sin "Guardar".
  function handleToggleInternalAgent(canUseInternalAgent: boolean) {
    updateUserMutation.mutate({ canUseInternalAgent });
  }

  // B4-b: desactivar pide confirmación (le saca el acceso al instante);
  // activar no.
  async function handleToggleActive() {
    if (
      user.isActive &&
      !(await confirm(`${user.fullName} pierde el acceso al instante. Podés reactivarlo después.`, {
        confirmLabel: "Desactivar",
        danger: true,
      }))
    )
      return;
    updateUserMutation.mutate({ isActive: !user.isActive });
  }

  async function handleDelete() {
    if (
      !(await confirm(`¿Eliminar a ${user.fullName} de la organización?`, {
        confirmLabel: "Eliminar",
        danger: true,
      }))
    )
      return;
    deleteUserMutation.mutate(user.id);
  }

  return (
    <tr>
      <td className="ds-cell-primary">{user.fullName}</td>
      <td className="ds-cell-muted">{user.email}</td>
      <td>
        {isSelf ? (
          roleLabel(user.role.name)
        ) : (
          // El rótulo queda oculto (labelHidden): la columna ya dice "Rol" y
          // el nombre accesible sigue siendo el de antes, "Rol de <nombre>".
          //
          // Role.name es `string` en el contrato (la tabla de roles del backend
          // podría tener otro), así que el genérico va explícito y un nombre
          // fuera de los del rubro cae en "": el control queda en blanco,
          // exactamente lo que hacía el <select> con un value sin <option>.
          <Select<RoleName>
            label={`Rol de ${user.fullName}`}
            labelHidden
            value={esRolAsignable(roles, user.role.name) ? user.role.name : ""}
            options={roles.map((rol) => ({ value: rol, label: roleLabel(rol) }))}
            onChange={(value) => {
              if (value) handleRoleChange(value);
            }}
            disabled={updateUserMutation.isPending}
          />
        )}
      </td>
      {esClinica ? (
        <td>
          {user.role.name === "ADMIN" ? (
            <span className="ds-cell-muted">Todas</span>
          ) : esRecepcion && (user.branches?.length ?? 0) === 0 ? (
            <Badge variant="danger">Sin sedes</Badge>
          ) : (
            (user.branches ?? []).map((b) => b.name).join(", ")
          )}
        </td>
      ) : null}
      <td>
        {/* Mapeo explícito, como en el resto de los listados: Inactivo no es
            un error ni un peligro, solo un estado neutro. */}
        {user.isActive ? (
          <Badge variant="success">Activo</Badge>
        ) : (
          <Badge variant="neutral">Inactivo</Badge>
        )}
      </td>
      <td>
        {/* Un ADMIN siempre tiene acceso (requireInternalAgentAccess no mira
            la columna para él): la casilla se muestra marcada y deshabilitada
            en vez de ofrecer un valor que no cambia nada. Cubre también la
            fila propia, que en esta pantalla ADMIN-only es siempre un ADMIN. */}
        {user.role.name === "ADMIN" ? (
          <input
            type="checkbox"
            checked
            disabled
            aria-label={`Acceso al agente interno de ${user.fullName}`}
            title="Un administrador siempre tiene acceso al agente interno"
          />
        ) : (
          <input
            type="checkbox"
            checked={user.canUseInternalAgent}
            disabled={updateUserMutation.isPending}
            aria-label={`Acceso al agente interno de ${user.fullName}`}
            onChange={(event) => handleToggleInternalAgent(event.target.checked)}
          />
        )}
      </td>
      <td>
        {/* Fila propia: sin controles de modificación — refleja
            visualmente el 400 real que el backend ya garantiza
            (targetUserId === actorUserId), mismo criterio que AdminRoute.
            Tampoco "Ver detalle": sería un menú de un solo ítem, justo lo que
            §8 descarta, y los datos propios ya están en la fila. */}
        {isSelf ? null : (
          <ActionsMenu
            label={`Más acciones de ${user.fullName}`}
            actions={[
              // Primero "Ver detalle": la acción de consulta, antes que las
              // de escritura (§28).
              { label: "Ver detalle", onClick: onVerDetalle },
              { label: "Editar nombre", onClick: () => setNombreAbierto(true) },
              ...(esClinica && esRecepcion
                ? [{ label: "Editar sedes", onClick: () => setSedesAbiertas("editar") }]
                : []),
              {
                label: user.isActive ? "Desactivar" : "Activar",
                onClick: () => void handleToggleActive(),
                disabled: updateUserMutation.isPending,
                // Desactivar le saca el acceso a alguien: destructiva. Activar
                // se lo devuelve: no.
                destructive: user.isActive,
              },
              {
                label: "Eliminar",
                onClick: handleDelete,
                disabled: deleteUserMutation.isPending,
                destructive: true,
              },
            ]}
          />
        )}
        {updateUserMutation.isError ? (
          <ErrorState>
            {updateUserMutation.error instanceof Error
              ? updateUserMutation.error.message
              : "No pudimos actualizar el usuario."}
          </ErrorState>
        ) : null}
        {sedesAbiertas ? (
          <SedesDelUsuarioDialog
            user={user}
            pasarARecepcion={sedesAbiertas === "pasar"}
            onClose={() => setSedesAbiertas(null)}
          />
        ) : null}
        {nombreAbierto ? (
          <NombreDelUsuarioDialog user={user} onClose={() => setNombreAbierto(false)} />
        ) : null}
        {deleteUserMutation.isError && deleteUserMutation.variables === user.id ? (
          <ErrorState>
            {deleteUserMutation.error instanceof Error
              ? deleteUserMutation.error.message
              : "No pudimos eliminar el usuario."}
          </ErrorState>
        ) : null}
      </td>
    </tr>
  );
}

export function UserListPage() {
  const { me } = useAuth();
  const roles = rolesAsignables(me);
  const esClinica = me?.industry === "CLINICA";

  const [page, setPage] = useState(1);
  const [role, setRole] = useState<RoleName | "">("");
  const [isActive, setIsActive] = useState<"true" | "false" | "">("");
  const [sortBy, setSortBy] = useState<UserSortBy>("fullName");
  const [sortOrder, setSortOrder] = useState<SortOrder>("asc");
  // Id de la fila cuyo pop up "Ver detalle" está abierto (§28). Estado local y
  // no una ruta: el detalle no tiene URL propia, decisión tomada en el ítem.
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);

  const usersQuery = useUsers({
    page,
    pageSize: PAGE_SIZE,
    role: role || undefined,
    isActive: isActive === "" ? undefined : isActive === "true",
    sortBy,
    sortOrder,
  });

  const rows = useMemo(() => usersQuery.data?.data ?? [], [usersQuery.data]);

  // La fila del detalle sale del array ya cargado, sin un GET aparte (no
  // existe GET /api/users/:id, y no hace falta: el listado trae el User
  // completo, §28). Si la fila desaparece el pop up se cierra solo.
  const detalle = rows.find((user) => user.id === detalleAbierto);

  return (
    <div>
      {/* Sin acción a la derecha: no hay ruta de creación de usuarios (entran
          por invitación). */}
      <PageHeader help={AYUDA.usuarios} title="Usuarios" />

      {/* Filtros, estados, tabla y paginación en la misma tarjeta que el
          resto de los listados (.ds-list-card). */}
      <div className="ds-list-card">
        <h2 className="ds-filters-title">Filtros</h2>
        <div className="ds-filters">
          <Select
            label="Rol"
            value={role}
            options={roles.map((rol) => ({ value: rol, label: roleLabel(rol) }))}
            emptyOption={{ label: "Todos" }}
            onChange={(value) => {
              setRole(value);
              setPage(1);
            }}
          />
          <Select
            label="Estado"
            value={isActive}
            options={[
              { value: "true", label: "Activo" },
              { value: "false", label: "Inactivo" },
            ]}
            emptyOption={{ label: "Todos" }}
            onChange={(value) => {
              setIsActive(value);
              setPage(1);
            }}
          />
          <Select
            label="Ordenar por"
            value={sortBy}
            options={[
              { value: "fullName", label: "Nombre" },
              { value: "createdAt", label: "Fecha de alta" },
            ]}
            onChange={(value) => {
              if (value) setSortBy(value);
            }}
          />
          {/* Antes era un <select> suelto sin rótulo; ahora lleva "Orden" como
            en el resto de los listados. Desde §46 sale del componente
            compartido, que lista Descendente primero como los otros once
            listados (acá estaba al revés). */}
          <SortOrderSelect value={sortOrder} onChange={setSortOrder} />
        </div>

        {usersQuery.isLoading ? <LoadingState variant="rows" /> : null}

        {usersQuery.isError ? (
          <ErrorState>
            No pudimos cargar los usuarios
            {usersQuery.error instanceof Error ? `: ${usersQuery.error.message}` : "."}
          </ErrorState>
        ) : null}

        {usersQuery.isSuccess && rows.length === 0 ? (
          <EmptyState title="No hay usuarios para mostrar" icon={UserCog} />
        ) : null}

        {usersQuery.isSuccess && rows.length > 0 ? (
          <Table accionesFijas>
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Email</th>
                <th>Rol</th>
                {esClinica ? <th>Sedes</th> : null}
                <th>Estado</th>
                <th>Acceso al agente interno</th>
                <th>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((user) => (
                <UserRow
                  key={user.id}
                  user={user}
                  isSelf={user.id === me?.id}
                  roles={roles}
                  esClinica={esClinica}
                  onVerDetalle={() => setDetalleAbierto(user.id)}
                />
              ))}
            </tbody>
          </Table>
        ) : null}

        {/* Pagination renderiza exactamente los mismos textos ("Anterior",
          "Página X de Y", "Siguiente") y el mismo disabled en los extremos
          que la paginación armada a mano que había acá. La única diferencia
          es que el número de página sale del estado local en vez de la
          respuesta; son el mismo valor porque la query se pide con ese
          `page`. */}
        {usersQuery.isSuccess ? (
          <Pagination
            page={page}
            totalPages={usersQuery.data.pagination.totalPages}
            onPrevious={() => setPage((current) => current - 1)}
            onNext={() => setPage((current) => current + 1)}
          />
        ) : null}
      </div>

      {/* Usuarios no tiene formulario de edición (se edita en línea): el
          detalle muestra lo que la fila ya muestra —nombre, email, rol y
          estado con el mismo Badge— más los dos datos del registro que
          ninguna celda tiene, último acceso y fecha de alta. */}
      {detalle ? (
        <Modal variant="dialog" title="Detalle del usuario" onClose={() => setDetalleAbierto(null)}>
          <DetailList
            sections={[
              {
                items: [
                  { label: "Nombre", value: detalle.fullName },
                  { label: "Email", value: detalle.email },
                  { label: "Rol", value: roleLabel(detalle.role.name) },
                  {
                    label: "Estado",
                    value: detalle.isActive ? (
                      <Badge variant="success">Activo</Badge>
                    ) : (
                      <Badge variant="neutral">Inactivo</Badge>
                    ),
                  },
                  {
                    label: "Acceso al agente interno",
                    value:
                      detalle.role.name === "ADMIN" || detalle.canUseInternalAgent ? "Sí" : "No",
                  },
                  { label: "Último acceso", value: formatDateTime(detalle.lastLoginAt) },
                  { label: "Fecha de alta", value: formatDateTime(detalle.createdAt) },
                ],
              },
            ]}
          />
        </Modal>
      ) : null}
    </div>
  );
}
