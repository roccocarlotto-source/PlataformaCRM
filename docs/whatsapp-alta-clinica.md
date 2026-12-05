# Alta del WhatsApp de una clínica

Cada clínica manda sus mensajes de WhatsApp (recordatorios de turno, QR de
reseña, control, seguimientos) **desde su propio número**, que vive en **su
propia cuenta de WhatsApp Business (WABA)**.

> Decisión de Rocco del 2026-10-12. Sin la cuenta propia conectada, una
> clínica **no puede activar** reglas que mandan WhatsApp: el sistema responde
> "Conectá el número de WhatsApp de la clínica". Las automotoras siguen con la
> cuenta de la plataforma, como hasta ahora.

## Dos formas de conectar la cuenta de la clínica

| Forma | Quién opera la cuenta | Cuándo |
|---|---|---|
| **App propia** (§1) | Una app de Meta **de la clínica**, en su propio portfolio. La clínica genera el token de su usuario del sistema y la plataforma lo usa, junto con el App Secret de su app | **La de hoy** (decisión del 2026-12-05). No necesita que la plataforma esté verificada en Meta |
| **Socio** (§2) | La app de Meta de la plataforma, como socia de la cuenta de la clínica | Cuando la plataforma sea Tech Provider verificado en Meta (empresa constituida y App Review). El código ya lo soporta |

Con app propia, el token y el App Secret se guardan **cifrados** en la
conexión, no salen en ninguna respuesta ni en los logs, y **al desconectar se
borran**. La plataforma usa el token de la clínica para todo lo que hace en su
nombre: responder, recordatorios, QR, control, seguimientos, plantillas y la
verificación del número de cada sede. Los avisos de Meta (mensajes entrantes,
estados de entrega, aprobación de plantillas) llegan a **una URL de webhook
propia de esa conexión**, firmados con el App Secret de la clínica. Sin app
propia (automotoras, la Clínica Demo, o una clínica conectada como socio), todo
sigue con la conexión de la plataforma.

Los números de ejemplo son ficticios.

---

## 1. Con la app propia de la clínica

### 1.1 Lo que hace la clínica en Meta

Todo con una persona que sea **administradora del portfolio comercial** de la
clínica en Meta (business.facebook.com). Conviene hacerlo en una llamada,
acompañándola.

**Paso 1: verificar el negocio.** En **Configuración del negocio → Centro de
seguridad → Verificación del negocio**, verificar la clínica con sus datos
legales. Sin verificar se puede empezar, pero Meta limita cuántas personas
distintas pueden recibir por día los mensajes que inicia la clínica (los
recordatorios). Tarda días: arrancarlo primero.

**Paso 2: la cuenta de WhatsApp y sus números.**

1. En **Configuración del negocio → Cuentas → Cuentas de WhatsApp**, crear la
   cuenta de WhatsApp Business de la clínica (si no la tiene).
2. Agregar **el número de cada sede**. Tiene que ser un número que **no esté
   en uso en la app de WhatsApp** (ni la común ni WhatsApp Business del
   celular): si hoy se usa ahí, hay que darlo de baja o migrarlo antes. Meta
   manda un código por SMS o llamada para verificarlo.
3. Cargar el **nombre visible** de cada número (el que ve el paciente, por
   ejemplo "Clínica Ejemplo"). Meta lo tiene que **aprobar**.
4. En **WhatsApp Manager → Configuración de la cuenta → Pagos**, agregar una
   tarjeta: Meta le cobra a la clínica los mensajes que manda.

**Paso 3: la app.** En **developers.facebook.com → Mis apps → Crear app**:

1. Tipo **Negocios** (Business), y como portfolio, **el de la clínica**.
2. Agregarle el producto **WhatsApp** y elegir la cuenta de WhatsApp de la
   clínica.
3. En **Configuración de la app → Básica**, cargar la **URL de la política de
   privacidad** de la clínica (Meta la pide para publicar la app).

**Paso 4: el usuario del sistema y su token.** En **Configuración del negocio
→ Usuarios → Usuarios del sistema**:

1. Crear un usuario del sistema **administrador** (por ejemplo, "Plataforma").
2. **Asignarle activos**: la app y la cuenta de WhatsApp, las dos con control
   total.
3. **Generar token**: elegir la app, vencimiento **Nunca**, y los permisos
   `whatsapp_business_messaging` y `whatsapp_business_management`. El token
   se ve una sola vez: se pega directamente en la plataforma (§1.2).

**Paso 5: publicar la app.** En el panel de la app, pasarla de **Desarrollo**
a **Publicada** (Live). Meta no manda algunos avisos de webhook a una app en
desarrollo, así que se publica antes de atender pacientes. Como la app solo
opera la cuenta de la propia clínica, no necesita App Review.

### 1.2 Lo que nos pasa, y cómo

| Dato | Dónde lo encuentra | Cómo nos llega |
|---|---|---|
| **ID de la cuenta de WhatsApp (WABA ID)** | WhatsApp Manager → Configuración de la cuenta | Por chat o mail: no es secreto |
| **ID de la app** | developers.facebook.com → la app → Configuración → Básica | Por chat o mail: no es secreto |
| **ID del número de cada sede (Phone Number ID)**, y a qué sede corresponde | Panel de la app → WhatsApp → Configuración de la API | Por chat o mail: no es secreto |
| **Token del usuario del sistema** | Paso 4 | **Nunca por chat ni por mail.** Lo pega la clínica, o quien la acompaña en la llamada, directamente en la pantalla de la plataforma |
| **App Secret** | developers.facebook.com → la app → Configuración → Básica → Mostrar | Igual que el token |

### 1.3 Lo que hace la plataforma

1. **Conectar.** En **Plataforma → WhatsApp de una clínica**, elegir la
   clínica, dejar **Con la app de Meta de la clínica**, pegar los cuatro datos
   (WABA ID, ID de la app, token y App Secret) y tocar **Conectar**. Antes de
   guardar nada, el sistema le confirma a Meta que el token es de esa app,
   que el App Secret es el de esa app y que el token ve la cuenta. Después
   suscribe la app de la clínica a su cuenta y manda a aprobación las
   plantillas de sus reglas, en su cuenta. Si algo falla, no se guarda nada y
   la pantalla dice por qué.
2. **El webhook.** La pantalla muestra la **URL de devolución de llamada**
   (`https://<api>/webhooks/whatsapp/c/<id de la conexión>`) y el **token de
   verificación**, que **se ve una sola vez**. En la app de la clínica:
   **WhatsApp → Configuración → Webhook → Editar**, pegar los dos y
   verificar. Después, en **Campos del webhook**, suscribir `messages` y
   `message_template_status_update`. La pantalla pasa a **Verificado por
   Meta**.
3. **Asignar el número de cada sede.** En **Plataforma → Número de
   WhatsApp**, elegir el agente de cada sede y pegar su **Phone Number ID**.
   El sistema verifica, con el token de la clínica, que el número sea de su
   cuenta.
4. **Activar las reglas.** Cuando Meta aprueba las plantillas, la clínica ya
   puede activar sus reglas (recordatorio, QR de reseña, control).

**Si Meta rechaza el token** (venció, lo revocaron, o el usuario del sistema
perdió el acceso), la pantalla lo avisa en rojo y no sale ningún WhatsApp de
esa clínica. Se le pide un token nuevo (paso 4 de §1.1) y se pega en
**Cambiar el token**: el webhook sigue igual.

**Para desconectar**, primero hay que desactivar las reglas de la clínica que
mandan WhatsApp. Desconectar borra el token y el App Secret, y su webhook deja
de recibir avisos. Para volver a conectar se cargan de nuevo: la URL del
webhook es la misma, pero el token de verificación es nuevo.

---

## 2. Como socio (cuando la plataforma sea Tech Provider)

La clínica **no nos da tokens**: nos agrega como **socio** de su cuenta, y la
plataforma la opera con su propia app y su propio usuario del sistema. Requiere
que la app de la plataforma tenga **Advanced Access** a
`whatsapp_business_management` y `whatsapp_business_messaging` (App Review y
la verificación de la empresa de la plataforma).

### 2.1 Lo que hace la clínica

1. **Cuenta de WhatsApp, números y pagos:** como el paso 2 de §1.1.
2. **Agregarnos como socio.** En **Configuración del negocio → Cuentas →
   Cuentas de WhatsApp**, elegir la cuenta de la clínica, pestaña **Socios →
   Asignar socio**, pegar el **ID de negocio de la plataforma** (se lo
   pasamos nosotros) y dar **control total**.
3. **Verificar el negocio** (recomendado): como el paso 1 de §1.1.

Nos pasa el **WABA ID**, el **Phone Number ID** de cada sede y el **ID de su
negocio** (para confirmar que el socio es el correcto). Nunca contraseñas,
códigos ni tokens.

### 2.2 Lo que hace la plataforma

1. En el Meta Business de la plataforma, **aceptar la cuenta compartida** y
   **asignársela al System User de la plataforma** con control total.
2. En **Plataforma → WhatsApp de una clínica**, elegir **Como socio**, pegar el
   **WABA ID** y tocar **Conectar**. El sistema suscribe la app de la
   plataforma a la cuenta y manda a aprobación las plantillas de sus reglas.
   Los avisos llegan al webhook general de la plataforma.
3. **Asignar el número de cada sede** y **activar las reglas**, como en §1.3.

Una clínica conectada con app propia puede pasar a socio (y al revés) con
**Cambiar la cuenta**: al pasar a socio, sus credenciales se borran.
