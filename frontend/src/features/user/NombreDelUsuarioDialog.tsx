import { useState } from "react";
import { ErrorState } from "../../design-system/ErrorState";
import { FormField } from "../../design-system/FormField";
import { Modal } from "../../design-system/Modal";
import { useUpdateUser } from "./mutations";

// El ADMIN cambia el nombre de un usuario de su organización (Usuarios → ⋮ →
// Editar nombre). Es el nombre que se ve en toda la app: "Asignado a", el
// autor de una tarea, el pie del menú. El propio no se edita desde acá.
export function NombreDelUsuarioDialog({
  user,
  onClose,
}: {
  user: { id: string; fullName: string };
  onClose: () => void;
}) {
  const [nombre, setNombre] = useState(user.fullName);
  const updateUser = useUpdateUser(user.id);
  const limpio = nombre.trim();

  function guardar() {
    if (limpio === user.fullName) {
      onClose();
      return;
    }
    updateUser.mutate({ fullName: limpio }, { onSuccess: onClose });
  }

  return (
    <Modal
      variant="dialog"
      title={`Editar el nombre de ${user.fullName}`}
      onClose={onClose}
      closeLabel="Cancelar"
      primaryAction={{
        label: "Guardar",
        onClick: guardar,
        disabled: limpio.length === 0,
        loading: updateUser.isPending,
      }}
    >
      <FormField label={<span className="ds-required">Nombre</span>}>
        <input
          type="text"
          value={nombre}
          maxLength={255}
          autoFocus
          onChange={(event) => setNombre(event.target.value)}
        />
      </FormField>
      {updateUser.isError ? (
        <ErrorState>
          {updateUser.error instanceof Error
            ? updateUser.error.message
            : "No pudimos guardar el nombre."}
        </ErrorState>
      ) : null}
    </Modal>
  );
}
