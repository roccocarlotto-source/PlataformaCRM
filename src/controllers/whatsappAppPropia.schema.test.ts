import assert from "node:assert/strict";
import { test } from "node:test";
import { cambiarTokenDeLaAppPropiaSchema, conectarAppPropiaSchema } from "./agentAdmin.controller";

// ---------------------------------------------------------------------------
// Lo que acepta el alta con app propia (docs/whatsapp-alta-clinica.md). Los
// mensajes de error no repiten lo que se mandó: el token y el App Secret no
// pueden volver en una respuesta, ni siquiera mal escritos.
// ---------------------------------------------------------------------------

const TOKEN = "EAAG-token-de-prueba-no-real-0123456789";
const SECRETO = "0123456789abcdef0123456789abcdef";
const VALIDO = {
  wabaId: "900000000000001",
  metaAppId: "999000000000001",
  accessToken: TOKEN,
  appSecret: SECRETO,
};

test("alta: los cuatro datos, con espacios alrededor recortados", () => {
  const r = conectarAppPropiaSchema.parse({
    ...VALIDO,
    accessToken: `  ${TOKEN}\n`,
    appSecret: ` ${SECRETO} `,
  });
  assert.deepEqual(r, VALIDO);
});

test("alta: ids con letras, App Secret que no es de 32 hex, token con espacios o corto, o un campo de más: error", () => {
  const malos = [
    { ...VALIDO, wabaId: "abc" },
    { ...VALIDO, metaAppId: "" },
    { ...VALIDO, appSecret: "no-es-hex-no-es-hex-no-es-hex-12" },
    { ...VALIDO, appSecret: SECRETO.slice(1) },
    { ...VALIDO, accessToken: "EAAG token con espacios adentro de prueba" },
    { ...VALIDO, accessToken: "corto" },
    { ...VALIDO, extra: "x" },
  ];
  for (const malo of malos) {
    const r = conectarAppPropiaSchema.safeParse(malo);
    assert.equal(r.success, false, JSON.stringify(Object.keys(malo)));
    const mensajes = JSON.stringify(r.error?.issues.map((i) => i.message));
    assert.ok(!mensajes.includes(SECRETO.slice(1)) && !mensajes.includes("EAAG"), mensajes);
  }
});

test("cambio de token: el token solo, o con un App Secret nuevo", () => {
  assert.deepEqual(cambiarTokenDeLaAppPropiaSchema.parse({ accessToken: TOKEN }), {
    accessToken: TOKEN,
  });
  assert.deepEqual(
    cambiarTokenDeLaAppPropiaSchema.parse({ accessToken: TOKEN, appSecret: SECRETO }),
    { accessToken: TOKEN, appSecret: SECRETO },
  );
  assert.equal(cambiarTokenDeLaAppPropiaSchema.safeParse({}).success, false);
  assert.equal(
    cambiarTokenDeLaAppPropiaSchema.safeParse({ accessToken: TOKEN, wabaId: "1" }).success,
    false,
    "el WABA y la app no se cambian por acá",
  );
});
