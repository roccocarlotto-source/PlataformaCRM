import { Link } from "react-router-dom";
import { Notice } from "../../design-system/Notice";

// La organización no tiene una moneda distinta de USD (preferida o
// alternativa): el agente no da precios en pesos, porque no sabe en qué moneda
// están (src/utils/monedaLocal.ts). Lo muestran Stock y Organización.
export function AvisoSinMonedaLocal({ conEnlace = true }: { conEnlace?: boolean }) {
  return (
    <Notice tone="warning" alert={false} title="Falta la moneda local">
      Sin una moneda local configurada, el agente no da precios en pesos: solo en USD.{" "}
      {conEnlace ? (
        <>
          Un administrador la carga en <Link to="/organization">Organización</Link>, como moneda de
          preferencia o alternativa.
        </>
      ) : (
        <>Cargala abajo como moneda de preferencia o alternativa (por ejemplo, UYU).</>
      )}
    </Notice>
  );
}
