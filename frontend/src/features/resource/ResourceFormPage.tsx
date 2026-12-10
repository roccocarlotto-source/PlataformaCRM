import { useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext";
import { concordancia, ejemplosDe, esClinica, vocabularioDe } from "../../auth/vocabulario";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { Button } from "../../design-system/Button";
import { Card } from "../../design-system/Card";
import { ErrorState } from "../../design-system/ErrorState";
import { FormField } from "../../design-system/FormField";
import { LoadingState } from "../../design-system/LoadingState";
import { Notice } from "../../design-system/Notice";
import { RequiredFieldsHint } from "../../design-system/RequiredFieldsHint";
import { Select } from "../../design-system/Select";
import { useFormDraft } from "../../lib/useFormDraft";
import { BranchSelect } from "../branch/BranchSelect";
import { RESOURCE_TYPE_OPTIONS } from "./labels";
import { useCreateResource, useReplaceWorkingHours, useUpdateResource } from "./mutations";
import { useResource, useWorkingHours } from "./queries";
import type { Resource, ResourceType, WorkingHoursSlot } from "./types";
import { WorkingHoursEditor } from "./WorkingHoursEditor";
import {
  agruparPorDia,
  aplanar,
  horarioVacio,
  validarHorario,
  type HorarioSemanal,
} from "./workingHours";

// El mismo tope que el backend (resource.controller.ts). El maxLength del
// navegador es comodidad; quien valida es Zod.
const MAX_NAME = 255;

interface ResourceFormValues {
  branchId: string | undefined;
  name: string;
  type: ResourceType | "";
  horario: HorarioSemanal;
}

const EMPTY_FORM: ResourceFormValues = {
  branchId: undefined,
  name: "",
  type: "",
  horario: horarioVacio(),
};

function toFormValues(resource: Resource, slots: WorkingHoursSlot[]): ResourceFormValues {
  return {
    branchId: resource.branchId,
    name: resource.name,
    type: resource.type,
    horario: agruparPorDia(slots),
  };
}

// ---------------------------------------------------------------------------
// Alta y edición de un recurso de la Agenda (ítem 75) — el modo se distingue
// del propio param de ruta (:id), mismo patrón que BranchFormPage.
//
// LA SUCURSAL NO SE PUEDE CAMBIAR EN EDICIÓN: updateResourceSchema no la
// acepta (un recurso no se muda, ver resource.service.ts) y mandarla sería un
// 400. Se muestra deshabilitada en vez de esconderla, mismo criterio que el
// branchId de AgentFormPage: que el dato esté a la vista informa más que su
// ausencia. El TIPO sí se puede cambiar: el PATCH lo acepta.
//
// EL HORARIO LABORAL VIVE ACÁ ADENTRO y no en una pantalla propia, y solo en
// edición: cuelga del id del recurso (PUT /resources/:id/working-hours), que en
// el alta todavía no existe. Se guarda con el MISMO botón que el resto —un solo
// "Guardar" como en todos los formularios— pero son dos requests: primero el
// PATCH del recurso y después el PUT con la semana entera. Si el segundo falla,
// la pantalla lo dice y no navega, para no perder el horario tipeado.
// ---------------------------------------------------------------------------
export function ResourceFormPage() {
  const { id } = useParams<{ id?: string }>();
  const isEditMode = id !== undefined;
  const navigate = useNavigate();
  // Los textos con el vocabulario del rubro: en una automotora son los de
  // siempre ("recurso", "sucursal"); en una clínica, profesional y sede.
  const { me } = useAuth();
  const { recurso, sucursal } = vocabularioDe(me);
  const cr = concordancia(recurso);
  const cs = concordancia(sucursal);
  // ISSUE-017: en una clínica los profesionales se ven en su pantalla; la de
  // recursos no está en su menú.
  const listado = esClinica(me) ? "/clinica/profesionales" : "/resources";

  const resourceQuery = useResource(isEditMode ? id : undefined);
  const hoursQuery = useWorkingHours(isEditMode ? id : undefined);
  const createResourceMutation = useCreateResource();
  const updateResourceMutation = useUpdateResource(id ?? "");
  const replaceHoursMutation = useReplaceWorkingHours(id ?? "");

  // El borrador se hidrata cuando llegaron LAS DOS lecturas: con una sola, el
  // formulario arrancaría con el horario vacío y se quedaría así.
  const cargado =
    resourceQuery.data !== undefined && hoursQuery.data !== undefined
      ? toFormValues(resourceQuery.data, hoursQuery.data.workingHours)
      : undefined;
  // UX-5: en una clínica todo recurso es un profesional (Persona). Sala y Clase
  // no se ofrecen; si un recurso viejo ya tiene otro tipo, el campo se muestra
  // para que se vea y se pueda corregir.
  const clinica = esClinica(me);
  const [values, setValues] = useFormDraft<ResourceFormValues>(
    cargado ? resourceQuery.data?.id : undefined,
    cargado ?? (clinica ? { ...EMPTY_FORM, type: "PERSON" } : EMPTY_FORM),
  );
  const mostrarTipo = !clinica || values.type !== "PERSON";
  const sinHorario = aplanar(values.horario).length === 0;
  const [error, setError] = useState<string | null>(null);

  const isSubmitting =
    createResourceMutation.isPending ||
    updateResourceMutation.isPending ||
    replaceHoursMutation.isPending;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    // Los dos selects: mientras la lista carga, BranchSelect no renderiza
    // ningún input que el navegador pueda frenar (el hueco que el propio
    // componente documenta), y el `required` del combobox de Tipo tampoco
    // alcanza para un valor vacío.
    if (!isEditMode && !values.branchId) {
      setError(
        `Elegí ${cs.el} ${sucursal.singular} a ${cs.el} que pertenece ${cr.este} ${recurso.singular}.`,
      );
      return;
    }
    if (values.type === "") {
      setError(`Elegí el tipo de ${recurso.singular}.`);
      return;
    }

    if (!isEditMode) {
      try {
        await createResourceMutation.mutateAsync({
          branchId: values.branchId as string,
          name: values.name,
          type: values.type,
        });
        navigate(listado);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : `No pudimos guardar ${cr.el} ${recurso.singular}`,
        );
      }
      return;
    }

    // En edición el horario se valida ANTES de mandar nada: si está mal, no
    // tiene sentido guardar la mitad.
    const errorDeHorario = validarHorario(values.horario);
    if (errorDeHorario) {
      setError(errorDeHorario);
      return;
    }

    try {
      await updateResourceMutation.mutateAsync({ name: values.name, type: values.type });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `No pudimos guardar ${cr.el} ${recurso.singular}`,
      );
      return;
    }

    try {
      await replaceHoursMutation.mutateAsync(aplanar(values.horario));
      navigate(listado);
    } catch (err) {
      setError(
        `Los datos ${cr.del} ${recurso.singular} se guardaron, pero el horario no${
          err instanceof Error ? `: ${err.message}` : "."
        }`,
      );
    }
  }

  if (isEditMode && (resourceQuery.isLoading || hoursQuery.isLoading)) {
    return <LoadingState variant="lines" />;
  }

  if (isEditMode && (resourceQuery.isError || hoursQuery.isError)) {
    const causa = resourceQuery.error ?? hoursQuery.error;
    return (
      <ErrorState>
        No pudimos cargar {cr.el} {recurso.singular}
        {causa instanceof Error ? `: ${causa.message}` : "."}
      </ErrorState>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="ds-form">
      <PageHeader
        help={AYUDA.recursoForm}
        title={isEditMode ? `Editar ${recurso.singular}` : `${cr.Nuevo} ${recurso.singular}`}
      />
      <div className="ds-stack">
        <Card heading={`Datos ${cr.del} ${recurso.singular}`}>
          <div className="ds-field-grid">
            <FormField label={<span className="ds-required">Nombre</span>}>
              <input
                type="text"
                value={values.name}
                maxLength={MAX_NAME}
                placeholder={ejemplosDe(me).nombreDeRecurso}
                onChange={(event) => setValues({ ...values, name: event.target.value })}
                required
              />
            </FormField>

            {/* Sueltos, sin FormField: Select y BranchSelect traen su propio
                <label htmlFor> y FormField ES un <label>. */}
            {mostrarTipo ? (
              <Select
                label="Tipo"
                required
                value={values.type}
                options={RESOURCE_TYPE_OPTIONS}
                emptyOption={{ label: "Elegir tipo…" }}
                onChange={(type) => setValues({ ...values, type })}
              />
            ) : null}

            <BranchSelect
              id="resource-form-branch"
              label={sucursal.singularTitulo}
              emptyOptionLabel={`Elegir ${sucursal.singular}…`}
              value={values.branchId}
              onChange={(branchId) => setValues({ ...values, branchId: branchId || undefined })}
              required={!isEditMode}
              disabled={isEditMode}
            />
            {isEditMode ? (
              <p className="ds-hint ds-field-grid--full">
                {`No se cambia de ${sucursal.singular}: creá ${
                  recurso.genero === "femenino" ? "una nueva" : "uno nuevo"
                } en ${cs.el} ${sucursal.genero === "femenino" ? "correcta" : "correcto"}.`}
              </p>
            ) : null}
            {!isEditMode && clinica ? (
              <p className="ds-hint ds-field-grid--full">
                {`Después de guardar, editá ${cr.el} ${recurso.singular} y cargale el horario: sin horario propio no se ofrecen turnos (el de ${cs.el} ${sucursal.singular} no se usa en su lugar).`}
              </p>
            ) : null}
          </div>
        </Card>

        {isEditMode ? (
          <Card heading="Horario laboral">
            {sinHorario && clinica ? (
              <Notice tone="warning" alert={false}>
                {`Sin horario cargado, ${cr.este} ${recurso.singular} no ofrece turnos, ni en la agenda ni por el agente. El horario de ${cs.el} ${sucursal.singular} no se usa en su lugar.`}
              </Notice>
            ) : (
              <p className="ds-hint">Sin ninguna franja, no se ofrecen turnos.</p>
            )}
            <WorkingHoursEditor
              value={values.horario}
              onChange={(horario) => setValues({ ...values, horario })}
              disabled={isSubmitting}
            />
          </Card>
        ) : null}

        {error ? <ErrorState>{error}</ErrorState> : null}

        <div>
          <RequiredFieldsHint />
          <Button type="submit" variant="primary" disabled={isSubmitting} loading={isSubmitting}>
            {isSubmitting ? "Guardando…" : "Guardar"}
          </Button>
        </div>
      </div>
    </form>
  );
}
