import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLandingHtml } from "./qrLanding";
import { buildVoucherLandingHtml, voucherQrDataUrl } from "./voucherLanding";

// Página pública del cupón (ítem 178). Sin base y sin HTTP: función pura
// (async solo por la generación del QR).

const LINK = "https://nexoraqrs.com/v/5b0f7a4e-2c1d-4f3a-9e8b-1a2b3c4d5e6f";
const LABEL = "15% de descuento en el taller";
// CB-9: de qué negocio es y hasta cuándo vale (datos inventados).
const DE = { negocio: "Clínica Ejemplo", vence: "31 de diciembre de 2026" };

test("ACTIVE: label, 'Activo' y la imagen del QR como data URL PNG", async () => {
  const html = await buildVoucherLandingHtml({ status: "ACTIVE", label: LABEL, ...DE }, LINK);
  assert.ok(html.includes(`<h1>${LABEL}</h1>`));
  assert.ok(html.includes(">Activo<"));
  assert.match(html, /<img class="qr" src="data:image\/png;base64,[A-Za-z0-9+/=]+"/);
  assert.ok(html.includes(`src="${await voucherQrDataUrl(LINK)}"`), "codifica el link recibido");
});

test("CONSUMED: 'Ya canjeado', sin QR", async () => {
  const html = await buildVoucherLandingHtml({ status: "CONSUMED", label: LABEL, ...DE }, LINK);
  assert.ok(html.includes(`<h1>${LABEL}</h1>`));
  assert.ok(html.includes(">Ya canjeado<"));
  assert.equal(html.includes("<img"), false);
  assert.equal(html.includes("data:image"), false);
});

test("EXPIRED: 'Vencido', sin QR", async () => {
  const html = await buildVoucherLandingHtml({ status: "EXPIRED", label: LABEL, ...DE }, LINK);
  assert.ok(html.includes(">Vencido<"));
  assert.equal(html.includes("<img"), false);
});

test("estado nulo -> la MISMA landing genérica que el QR normal (DEC-007)", async () => {
  assert.equal(await buildVoucherLandingHtml(null, LINK), buildLandingHtml());
});

test("el label se escapa: texto libre de un ADMIN no inyecta HTML", async () => {
  const html = await buildVoucherLandingHtml(
    { status: "CONSUMED", label: `<script>alert("x")</script> & 'y'`, ...DE },
    LINK,
  );
  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"));
});

test("CB-9: dice de qué negocio es y hasta cuándo vale; vencido, cuándo venció; canjeado, sin fecha", async () => {
  const activo = await buildVoucherLandingHtml({ status: "ACTIVE", label: LABEL, ...DE }, LINK);
  assert.ok(activo.includes('<p class="negocio">Clínica Ejemplo</p>'));
  assert.ok(activo.includes("<title>Tu cupón de Clínica Ejemplo</title>"));
  assert.ok(activo.includes("Vale hasta el 31 de diciembre de 2026."));
  const vencido = await buildVoucherLandingHtml({ status: "EXPIRED", label: LABEL, ...DE }, LINK);
  assert.ok(vencido.includes("Venció el 31 de diciembre de 2026."));
  const canjeado = await buildVoucherLandingHtml({ status: "CONSUMED", label: LABEL, ...DE }, LINK);
  assert.equal(canjeado.includes("31 de diciembre"), false);
  const raro = await buildVoucherLandingHtml(
    { status: "ACTIVE", label: LABEL, negocio: "<b>Clínica</b>", vence: DE.vence },
    LINK,
  );
  assert.equal(raro.includes("<b>Clínica</b>"), false, "el nombre se escapa");
});
