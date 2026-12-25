// fetch con tiempo máximo, para las librerías que aceptan el suyo (los clientes
// de Supabase). Sin tope, un servicio que acepta la conexión y no contesta deja
// colgado el pedido de quien está usando la app. Si quien llama ya trae su
// señal, valen las dos: corta la primera.
export function fetchConTope(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const tope = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, tope]) : tope;
    return fetch(input, { ...init, signal });
  };
}

// 30 s y no los 10 s de las demás integraciones: el cliente admin también sube
// archivos a Storage.
export const TOPE_DE_SUPABASE_MS = 30_000;
