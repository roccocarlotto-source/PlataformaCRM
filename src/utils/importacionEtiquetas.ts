import {
  claveDeCampoPersonalizado,
  type DestinoDeContacto,
  type DestinoDeEmpresa,
  type DestinoDeHistorial,
  type DestinoDeStock,
  type TipoImportable,
} from "./importacionMapeo";

// ---------------------------------------------------------------------------
// Los nombres de los campos de la importación, para el CSV de cambios (B2-l):
// "Nombre" en vez de "firstName". Son los mismos que muestra el asistente
// (frontend/src/features/importacion/labels.ts, DESTINOS); como backend y
// frontend son paquetes separados, están en los dos, y
// importacionEtiquetas.test.ts verifica que coincidan.
// ---------------------------------------------------------------------------

export const ETIQUETAS_DE_DESTINO: {
  CONTACT: Record<DestinoDeContacto, string>;
  VEHICLE: Record<DestinoDeStock, string>;
  ACTIVITY: Record<DestinoDeHistorial, string>;
  COMPANY: Record<DestinoDeEmpresa, string>;
} = {
  CONTACT: {
    externalId: "Id en el sistema de origen",
    firstName: "Nombre",
    lastName: "Apellido",
    fullName: "Nombre completo",
    email: "Email",
    phone: "Teléfono",
    jobTitle: "Puesto",
    notes: "Notas",
    lifecycleStage: "Etapa",
    source: "Origen",
    ownerEmail: "Vendedor (email)",
    vehicleRef: "Vehículo de interés (código o patente)",
    companyName: "Empresa (nombre)",
    customerSince: "Cliente desde",
  },
  VEHICLE: {
    externalId: "Id en el sistema de origen",
    stockCode: "Código de stock del origen",
    make: "Marca",
    model: "Modelo",
    trim: "Versión",
    year: "Año",
    mileage: "Kilómetros",
    condition: "Condición (nuevo o usado)",
    price: "Precio",
    currency: "Moneda",
    priceUsd: "Precio en dólares",
    priceLocal: "Precio en moneda local",
    cost: "Costo",
    minPrice: "Precio mínimo",
    status: "Estado",
    color: "Color",
    fuelType: "Combustible",
    transmission: "Caja",
    licensePlate: "Patente",
    vin: "VIN",
    photos: "Fotos (links)",
  },
  ACTIVITY: {
    externalId: "Id en el sistema de origen",
    type: "Tipo (nota, llamada o tarea)",
    contactExternalId: "Id del contacto en el origen",
    contactEmail: "Email del contacto",
    contactPhone: "Teléfono del contacto",
    subject: "Asunto",
    body: "Texto",
    occurredAt: "Fecha",
    dueDate: "Vencimiento (tareas)",
    done: "Hecha (tareas)",
    authorName: "Autor original",
    assigneeEmail: "Responsable (email, tareas)",
  },
  COMPANY: {
    externalId: "Id en el sistema de origen",
    name: "Nombre",
    domain: "Dominio",
    industry: "Rubro",
    phone: "Teléfono",
    city: "Ciudad",
    country: "País",
    ownerEmail: "Responsable (email)",
  },
};

// El nombre de un campo de un cambio: el fijo, el del campo personalizado
// ("custom:<key>" → su etiqueta), o la clave tal cual si no se conoce.
export function etiquetaDelCampo(
  tipo: TipoImportable,
  campo: string,
  personalizados: ReadonlyMap<string, string>,
): string {
  const clave = claveDeCampoPersonalizado(campo);
  if (clave !== null) return personalizados.get(clave) ?? clave;
  const fijas: Record<string, string> = ETIQUETAS_DE_DESTINO[tipo];
  return fijas[campo] ?? campo;
}
