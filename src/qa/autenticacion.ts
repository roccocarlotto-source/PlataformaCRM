import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { AppError } from "../utils/AppError";

// ---------------------------------------------------------------------------
// El secreto de la API de QA (docs/monitoreo-sintetico.md §4.5): uno solo, que
// no es el de ninguna otra integración. Se guarda solo su hash
// (QA_API_SECRETO_HASH), con el mismo criterio que los accesos de voz
// (voz/accesos.ts): con el hash no se puede llamar a la API. Rotarlo es cambiar
// la configuración.
//
// FALLA CERRADO SIN HASH. Prendida y sin hash, la API contesta 401 a todo, en
// vez de frenar el arranque: un error de configuración de una herramienta
// interna no puede tirar la API de los clientes. El log de arranque lo avisa
// (ver qa/apiDeQa.routes.ts).
// ---------------------------------------------------------------------------

const BEARER = /^Bearer ([^\s]+)$/;

// El hash de los bytes exactos que llegan, sin trim ni normalización.
export function hashDelSecretoDeQa(secreto: string): string {
  return createHash("sha256").update(secreto, "utf8").digest("hex");
}

// Los dos lados son SHA-256 (32 bytes siempre): timingSafeEqual nunca corta por
// largo, así que el tiempo no dice cuánto se parecía el secreto.
export function coincideElSecretoDeQa(hashGuardado: string | undefined, secreto: string): boolean {
  if (!hashGuardado) return false;
  const esperado = Buffer.from(hashGuardado, "hex");
  const recibido = Buffer.from(hashDelSecretoDeQa(secreto), "hex");
  return esperado.length === recibido.length && timingSafeEqual(esperado, recibido);
}

// El mismo 401 para todo: sin secreto, con uno incorrecto o sin hash cargado.
export function crearAutenticacionDeQa(hashGuardado: string | undefined): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const secreto = BEARER.exec(req.headers.authorization ?? "")?.[1];
    if (!secreto || !coincideElSecretoDeQa(hashGuardado, secreto)) {
      next(new AppError("No autorizado", 401));
      return;
    }
    next();
  };
}
