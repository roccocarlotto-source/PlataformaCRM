import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fetchConTope } from "./fetchConTope";

// Un servidor que acepta la conexión y no contesta nunca, salvo en /ok.
let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/ok") res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test("corta cuando el servidor no contesta dentro del tope", async () => {
  await assert.rejects(fetchConTope(100)(`${baseUrl}/colgado`), { name: "TimeoutError" });
});

test("respeta también la señal de quien llama", async () => {
  await assert.rejects(
    fetchConTope(60_000)(`${baseUrl}/colgado`, { signal: AbortSignal.timeout(50) }),
    { name: "TimeoutError" },
  );
});

test("una respuesta a tiempo pasa igual", async () => {
  const res = await fetchConTope(5_000)(`${baseUrl}/ok`);
  assert.equal(await res.text(), "ok");
});
