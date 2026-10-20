# PLAN — TimeSure: Registro Electrónico de Jornada ("checadas")

**Fecha:** 2026-10-14 · **Estado:** Fases 1 a 5 hechas y desplegadas en pruebas (https://timesure.82-223-44-29.nip.io); empresa de demostración «piloto» lista para enseñarla. Sigue el piloto en la oficina antes de que termine octubre
**Para:** IAMET (su CRM) y el cliente nuevo (instancia multiempresa) · **Trabajo en `pruebas`, nunca prod sin orden**
**Documento del cliente:** `~/Downloads/Registro_Electronico_Jornada_2027.pdf` (spec funcional genérica, v1.0 28/09/2026)

> Esto ya no es "que le funcione al cliente": si el registro falla o se puede manipular, el patrón
> incumple la ley. El núcleo de evidencia se construye primero, se prueba con sabotaje deliberado y
> solo después se le ponen pantallas.

---

## 1. Base legal (verificada 2026-10-07)

- Reforma a la LFT publicada en el DOF el **1 de mayo de 2026**. Art. 132 fracc. XXXIV: el patrón
  debe llevar un **registro electrónico de inicio y término de la jornada de cada trabajador**,
  conservarlo y exhibirlo a la autoridad. El registro **pactado con el trabajador hace prueba plena**.
- Exigible desde el **1 de enero de 2027**. Multa 250–5,000 UMA (art. 994 fracc. IV Bis).
- Jornada ordinaria semanal: **46 h (2027), 44 (2028), 42 (2029), 40 (2030)**. Horas extra: máx.
  9/10/11/12 por semana según año, 4 h/día y 4 días/semana, pago 100 %, excedente 200 %.
- La STPS debe emitir disposiciones técnicas antes de 2027; **no publicadas a la fecha** → toda regla
  regulatoria es parámetro con vigencia, nunca constante en código.
- Biometría = dato sensible (LFPDPPP 2025): consentimiento expreso por escrito, aviso de privacidad
  específico, alternativa no biométrica obligatoria.
- Conservación: controles de asistencia durante la relación y después de terminada (art. 804 LFT);
  retención configurable, mínimo 2 años, bloqueo de borrado dentro del plazo.
- Integridad de mensajes de datos / fecha cierta: NOM-151-SCFI-2016 (constancia de conservación por
  PSC acreditado, ~23 MXN por constancia) como complemento opcional.

## 2. Enfoque: híbrido

**Ley** (mínimo innegociable) + **lo valioso del documento del cliente** (marca capturada ≠ válida,
intentos rechazados conservados, corrección por capas con motivo, vigencias en configuración,
cierres de periodo, horas extra detectadas vs autorizadas, expediente de inspección) + **lo nuestro**
(integración con "Mi día", calendario como contexto de campo, PWA offline de levantamientos, avisos
del asistente al supervisor, copia verificable al trabajador, marca de la empresa en el expediente).

**Fuera por ahora** (extensiones bajo demanda): reloj físico, biometría con plantillas, geocercas
poligonales, multi zona horaria fina, SaaS/planes (ya lo resuelve el multiempresa), conectores
específicos de nómina (CONTPAQi, NOMIPAQ, Aspel NOI) sobre un formato neutro de incidencias.

## 3. Núcleo de evidencia (Punto 1) — DISEÑO CERRADO

### 3.1 El libro de evidencia
Una sola bitácora de **solo inserción por empresa** (`rh_libro`), donde entra TODO lo que afecta una
jornada: marcas, correcciones, solicitudes de incidencia, aprobaciones/rechazos, cambios de horario,
tolerancia o geocerca, consentimientos, accesos/exportaciones de evidencia, cierres y reaperturas.
Lo que no está en el libro no existe; lo que está no cambia.

Cada entrada: `seq` (consecutivo por empresa, sin huecos), `uuid`, `tipo`, `trabajador_id`
(inmutable), `ts_captura` (reloj del dispositivo, cuando aplica), `ts_servidor` (NTP), `actor`
(usuario o dispositivo), `origen` (web/pwa/quiosco/api), `contexto` (ip, user agent, dispositivo
registrado, lat/lon/precisión si hay), `datos` (JSON canónico del evento), `ref_seq` (entrada a la
que corrige o resuelve), `estado` (válida/rechazada/pendiente/excepción/anulada), `hash_prev`,
`hash`, `version_hash`.

### 3.2 Inmutabilidad impuesta por la base, no por el código
- El usuario MySQL de la instancia recibe **INSERT y SELECT** sobre `rh_libro` (y las tablas de
  evidencia), **sin UPDATE ni DELETE**. Aunque exista un bug o un botón, MySQL lo rechaza.
- En Django: modelo sin `save()` para actualizar (solo `create`), `delete()` deshabilitado, y los
  `Meta.default_permissions` reducidos. Las correcciones son entradas nuevas con `ref_seq` y motivo
  obligatorio; la original permanece consultable.
- Trabajadores, centros y horarios **nunca se borran**: se dan de baja con vigencia.

### 3.3 Cadena de huellas
- `hash = SHA-256(version_hash | seq | uuid | tipo | trabajador_id | ts_captura | ts_servidor |
  actor | origen | contexto_canónico | datos_canónico | ref_seq | estado | hash_prev)`.
- **Serialización canónica** (JSON con claves ordenadas, sin espacios, UTF-8, fechas ISO-8601 en UTC
  con milisegundos, decimales como texto) documentada y **versionada** (`version_hash`), para que un
  verificador externo reproduzca la huella años después aunque el código cambie.
- **Serialización de la cadena (obligatoria):** la inserción toma un bloqueo en la cabeza del libro
  (`SELECT ... FOR UPDATE` sobre `rh_libro_cabeza` por empresa, dentro de la transacción) y asigna
  `seq` y `hash_prev` de forma estrictamente secuencial. Dos marcas en el mismo segundo (cambio de
  turno) no pueden bifurcar la cadena. Prueba de carga concurrente incluida en la Fase 2.
- Cualquier alteración de una fila rompe todas las huellas posteriores; cualquier borrado deja hueco
  en `seq`. El verificador señala ambas cosas.

### 3.4 Dos sellos de tiempo
`ts_captura` (lo que dijo el dispositivo, incluso offline) y `ts_servidor` (hora NTP del servidor al
recibir). Diferencia mayor a un umbral configurable → la marca queda en excepción, nunca se "corrige"
la hora. **El servidor debe sincronizar por NTP y quedar vigilado** (verificación en la instalación).

### 3.5 Configuración como evidencia
Horarios, turnos, tolerancias, geocercas, parámetros regulatorios (tabla 2027–2030) y políticas se
**versionan con fecha de vigencia** y cada cambio entra al libro. Todo cálculo usa la regla vigente
en la fecha del evento. Cambiar hoy una tolerancia no mueve ni un retardo de ayer.

### 3.6 Consentimiento como evidencia
El acuerdo con el trabajador (lo que hace que el registro sea prueba plena) y el aviso de privacidad
se aceptan dentro del sistema y entran al libro con la **versión exacta del texto**, fecha, hora,
dispositivo e IP. Sin consentimiento vigente el sistema avisa y lo pide. El texto final lo revisa un
abogado laboral antes de enero (pendiente del usuario).

### 3.7 Segregación y accesos
Quien solicita no aprueba (política configurable de doble control). Ver, exportar o imprimir
evidencia ajena entra al libro con actor y hora.

### 3.8 Cierres y anclas externas
- **Cierre de periodo** (semanal o quincenal por empresa): entra al libro con la huella raíz del
  periodo (hash de la última entrada incluida). Reapertura solo con permiso especial, y también entra
  al libro.
- **Copia al trabajador:** al cierre, cada trabajador recibe (y puede descargar cuando quiera) su
  reporte con su huella y un QR para verificarlo. Si el patrón alterara algo, la copia no coincide.
- **Depósito externo inmutable:** el expediente del cierre (PDF + JSON) y su huella se copian a un
  almacenamiento en la nube con bloqueo de escritura (WORM) fuera del servidor, con retención
  configurable; nadie, ni nosotros, puede modificar ni borrar antes del plazo. Es también el respaldo
  externo que faltaba. Para los clientes, nuestro VPS ya es custodia independiente (el patrón no tiene
  acceso al servidor); el depósito protege contra desastre y contra nosotros.
- **NOM-151 opcional:** conector configurable por empresa para pedir constancia de conservación sobre
  la huella de cada cierre (sello oficial de fecha cierta). IAMET como patrón y cualquier cliente lo
  encienden si lo quieren.
- Detección de retroceso: si la base se restaura a un respaldo viejo, el consecutivo y el depósito
  externo (cierres que ya no existen) lo delatan.

### 3.9 Expediente y verificación
- **Formato propio, abierto:** PDF con la marca de la empresa + JSON/CSV con cada entrada del libro
  del periodo (seq, uuid, sellos, origen, contexto, estado, hash, hash_prev), correcciones como
  eventos aparte, cierre con huella raíz y, si existe, folio de constancia. Identificadores y fechas
  intactos (trazabilidad).
- **Verificador** en el CRM (accesible a inspector/juzgado con el archivo en mano): recorre la cadena,
  compara con la huella del cierre y con el depósito externo, y dice íntegro / alterado / incompleto.
- **Prueba de sabotaje incluida en la entrega:** alterar una fila a propósito y mostrar que el
  verificador la señala. Se repite en cada despliegue.
- Nómina: formato neutro de incidencias del periodo + exportación genérica CSV; adaptadores
  específicos (CONTPAQi, NOMIPAQ, NOI) bajo demanda. El registro no depende de ninguno.

### 3.10 Lo que el software no resuelve
- Que un compañero cheque por otro (buddy punching): se mitiga con identidad reforzada (3.11) y se
  vuelve visible con detección de anomalías; la sanción es del reglamento interior, no del sistema.
- Que el patrón simplemente no use el sistema: el tablero muestra jornadas esperadas sin marcas.
- La validez jurídica final del consentimiento y del expediente la firma un abogado laboral.

### 3.11 Identidad del que marca (HECHO 2026-10-20; la propuesta original sigue abajo)
Niveles configurables por empresa, de menor a mayor:
1. **Básico:** usuario y contraseña del CRM. Solo evidencia de IP/dispositivo.
2. **Reforzado (default recomendado):** dispositivo registrado. El teléfono o navegador del trabajador
   se registra una vez con una llave propia (WebAuthn/passkey: la huella o la cara se verifican en el
   propio teléfono, nosotros NO guardamos biométricos) y cada marca va firmada por ese dispositivo.
   Máx. 2 dispositivos por persona; alta y reposición de dispositivo aprobadas por RH y anotadas en
   el libro. Geolocalización en campo.
3. **Estricto:** reforzado + foto al marcar en quiosco (evidencia, no reconocimiento) o lector
   biométrico con consentimiento LFPDPPP completo.
- **IP:** nunca como candado (cambia, NAT, celulares); sí como evidencia y como señal de "centro
  autorizado" (red de la oficina).
- **Detección de anomalías** en todos los niveles: mismo dispositivo marcando por varias personas,
  marcas de distintas personas con segundos de diferencia desde el mismo origen, viajes imposibles,
  patrones de retardo justo en la tolerancia. Van a revisión del supervisor, nunca se descartan solas.

## 3.12 Ubicación y personal en campo
- Lugares válidos para una persona en un momento: centros de trabajo con geocerca circular; sitios de
  clientes (coordenada + radio sobre la dirección que ya tiene el CRM); **la agenda** (visita,
  levantamiento o instalación en el calendario autoriza ese sitio en esa ventana sin configurar
  nada); sitios temporales autorizados por el supervisor por fecha/proyecto; domicilio para
  modalidad remota.
- Marca fuera de lugar autorizado → se guarda con causa, estado **excepción**, aviso inmediato al
  trabajador y tarjeta al supervisor en Mi día; no abre ni cierra jornada hasta resolverse.
  Evento opcional "inicio de ruta": evidencia sin abrir jornada (si la empresa paga traslado, lo
  configura).
- GPS falso: rechazar/excepcionar ubicaciones de simulador (flag del dispositivo), coherencia
  precisión/red, viajes imposibles entre marcas, cruce con la última visita del calendario.
  **Prueba fuerte para campo: QR o NFC fijo en el sitio del cliente** (marcar = escanear; opción de
  Fase 2). Fotos de evidencia de levantamientos respaldan la visita.
- El trabajador ve ANTES de marcar si está en sitio válido y qué pasará con su marca.

## 3.13 Matriz de escenarios (todos entran al mismo libro y al mismo motor)

| # | Escenario | Canal | Trato |
|---|---|---|---|
| 1 | Oficina, desde el CRM en la computadora | Web ("Iniciar mi día") | Válida si la IP/red o la geocerca de la oficina coincide; si no, excepción |
| 2 | Teléfono en oficina, planta o cliente autorizado | PWA | Válida por geocerca/agenda; con dispositivo registrado |
| 3 | Teléfono fuera de sitio autorizado (casa, tránsito, cine) | PWA | Excepción con causa; supervisor resuelve |
| 4 | Teléfono sin señal (planta, campo) | PWA offline | Hora original conservada, sincroniza después, hora de sincronización aparte; anomalías de reloj a revisión |
| 5 | Sitio de cliente con QR/NFC fijo | PWA + escaneo | Válida con prueba de presencia física |
| 6 | Checador físico (huella, tarjeta, rostro) | Reloj → API o archivo | Marcas entran con dispositivo y centro; lotes tardíos marcados; biometría bajo LFPDPPP |
| 7 | Quiosco compartido en planta (tablet/PC) | Quiosco + PIN + foto | Para quien no tiene teléfono o cuenta; dispositivo registrado al centro |
| 8 | Personal sin cuenta en el CRM ni teléfono | Quiosco o reloj físico | Trabajador existe en RH sin usuario; PIN |
| 9 | Home office / remoto (NOM-037) | Web o PWA | Domicilio como sitio autorizado para esa modalidad |
| 10 | Comisión o viaje fuera de la ciudad | PWA | Autorización temporal de ubicación o "sin validación de ubicación" por periodo, aprobada y anotada |
| 11 | Dos o más centros en un día | PWA / quiosco | Secuencia válida entre sitios; jornada continua |
| 12 | Descansos / comida | Cualquiera | Eventos inicio/fin de descanso; política decide si computa |
| 13 | Turno nocturno que cruza medianoche, rotaciones, guardias | Cualquiera | Jornada asignada al turno vigente, no partida por fecha |
| 14 | Entrada sin salida / salida sin entrada / doble entrada | Cualquiera | Incidencia de omisión o secuencia; jornada incompleta hasta corrección aprobada |
| 15 | Día sin marcas | — | Falta detectada salvo incidencia aprobada (vacaciones, incapacidad, permiso, festivo, comisión) |
| 16 | Marca muy temprana o salida muy tarde | Cualquiera | Tolerancias; tiempo extra detectado, no truncado; alerta preventiva |
| 17 | Supervisor o RH marca a nombre de alguien (teléfono muerto, olvido) | Web | NUNCA como marca normal: solicitud/corrección con motivo, aprobación segregada, entra al libro |
| 18 | Otro sistema envía marcas (integración) | API con token | Fase 5; mismo evento, mismo motor |

Pendiente del usuario: qué escenarios aplican a IAMET y cuáles al cliente nuevo; con eso se decide
qué canales entran en la Fase 2 (web + PWA + quiosco) y cuáles van a la 5 (reloj físico, API).

## 3.14 Perfiles de marcación (configuración, no código por cliente)
El motor cubre los 18 escenarios; cada empresa activa lo que usa mediante **perfiles** asignados a
cada trabajador (con vigencia). Se entregan 4 perfiles universales listos; la empresa los ajusta o
crea otros desde Administración → RH, sin desarrollo:

| Perfil | Canales | Ubicación | Offline | Identidad |
|---|---|---|---|---|
| **Oficina** | Web (Iniciar mi día) y PWA | Geocerca del centro o red de la oficina | No necesario | Reforzado |
| **Campo** | PWA (+ QR/NFC en sitio opcional) | Centros + clientes + agenda + sitios temporales | **Sí, obligatorio** | Reforzado + geolocalización |
| **Planta / sin teléfono** | Quiosco con PIN y foto (o reloj físico cuando exista) | Dispositivo fijo = centro | Sí (cola local en el quiosco) | PIN + foto |
| **Remoto** | Web y PWA | Domicilio autorizado (NOM-037) | No necesario | Reforzado |

Cada perfil define: canales permitidos, si exige ubicación y qué pasa sin ella (rechazo o excepción),
tolerancias de retardo, si computan descansos, nivel de identidad, y si permite inicio de ruta.
Un trabajador puede cambiar de perfil con fecha de vigencia (el cálculo usa el vigente ese día).

## 3.15 Offline (fundamental, Fase 2)
- La PWA guarda la marca localmente con `uuid`, `ts_captura`, ubicación si la obtuvo y el canal, la
  muestra como "pendiente de sincronizar" y la envía al recuperar red. El servidor pone
  `ts_servidor`, valida geocerca/secuencia al recibirla y marca anomalías de reloj (diferencia
  captura/sincronización mayor al umbral) o lotes tardíos. El `uuid` evita duplicados al reintentar.
- Base: `lev_offline.js` de levantamientos (cola local + sincronización) ya probado en campo.
- Requisitos: PWA instalada en el teléfono (HTTPS, service worker), dispositivo registrado antes de
  salir a campo. El quiosco también tiene cola local por si se cae la red de la planta.
- La marca offline nunca se "corrige" al sincronizar: ambas horas quedan en el libro.

## 4. Base existente en el CRM (se reutiliza)
`AsistenciaJornada` (Iniciar mi día / pausar / terminar, `api/jornada/*`, widget
`_widget_recordatorio_entrada.html`; 170 jornadas de 10 usuarios al mes en prod) → se convierte en
la marca legal. `EficienciaMensual` / empleado del mes se alimentan de jornadas válidas. PWA offline
de levantamientos (`lev_offline.js`) → base de la marcación móvil sin datos. `EmpresaConfig`,
módulos por bandera y multiempresa → el módulo nace multiempresa sin trabajo extra.

## 5. Fases

| Fase | Entregable | Días |
|---|---|---|
| 1 Núcleo | Centros de trabajo, horarios/turnos con vigencia, tipos de incidencia, parámetros regulatorios 2027–2030 con vigencia, dispositivos/quioscos, consentimiento y aviso, sección RH en Administración, módulo `rh` por bandera | 3 |
| 2 Evidencia y marcación | **Libro de evidencia primero** (permisos MySQL, cadena serializada, huellas canónicas versionadas, dos sellos, prueba de concurrencia y de sabotaje); luego captura web (Iniciar mi día), **PWA móvil con offline obligatorio**, quiosco con PIN y foto, QR/NFC en sitio; 4 perfiles universales; motor de validación (secuencia, duplicados, horario, dispositivo, geocerca circular) con intentos rechazados conservados; identidad reforzada | 5 |
| 3 Jornada e incidencias | Cálculo diario/semanal con la tabla por año, retardos, faltas, omisiones, descansos, horas extra detectadas vs autorizadas (sin truncar salidas), solicitudes con adjuntos, aprobación con segregación, correcciones por capas con motivo, avisos en Mi día | 4 |
| 4 Control, expediente y custodia | Cierres y reaperturas, reportes por trabajador/centro/excepciones/auditoría, expediente PDF+JSON con marca de la empresa, verificador, copia al trabajador con QR, depósito externo inmutable, tablero de cumplimiento, exportación neutra de incidencias, bitácora de accesos | 4 |
| 5 Bajo demanda | Conectores de nómina, constancia NOM-151, reloj físico, biometría, geocercas polígono, multi zona horaria | según cliente |

Total fases 1–4: **16 días hábiles**, con margen antes del 1 de enero de 2027.

## 6. Decisiones del usuario (2026-10-08)

1. **Nómina / integridad:** no depender de ningún sistema de nómina ni entregar un Excel manipulable.
   Capas 1 y 3 completas; capa 2 = copia al trabajador + depósito externo inmutable; NOM-151 opcional.
   Nómina = formato neutro + adaptadores bajo demanda.
2. **Quién checa: TODOS.** Sin excepciones por puesto; directivos y jefes también. Consecuencia: el
   catálogo de trabajadores de RH es independiente de las cuentas del CRM (un trabajador puede
   existir sin usuario; para quiosco usa PIN; si tiene cuenta, se liga). El quiosco con PIN + foto
   entra en la Fase 2.
3. **Canales: 100 % digital y en la nube**, solo computadora, tablet y teléfono (web, PWA, quiosco en
   tablet). Sin relojes físicos ahora; el sistema queda **abierto a integraciones con terceros y
   dispositivos físicos** mediante el canal de integración (API con token, mismo evento, mismo
   motor; el contrato del evento se publica desde la Fase 2 aunque el conector se construya en la 5).
   No hay datos históricos que importar.
4. **Roles: libertad para que cada empresa (IAMET incluida) cree sus roles** de RH/aprobación desde
   Administración (ver equipo, aprobar incidencias, aprobar horas extra, cerrar periodo, exportar
   expediente, configurar horarios/perfiles, auditar). **Límites duros que ningún rol puede saltar:**
   todos checan, nadie modifica ni borra el libro (ni el jefe, ni el dueño, ni nosotros desde la
   app), toda corrección es solicitud + aprobación de otra persona (doble control siempre activo;
   cada empresa necesita al menos dos aprobadores), y toda acción de un rol entra al libro.
5. Pendiente: abogado laboral para el consentimiento y el expediente; proveedor del depósito externo;
   registrar dominios timesure.mx / .com.mx; registro de marca mixta en el IMPI; logotipo y lema.

## 6b. Arquitectura: PRODUCTO INDEPENDIENTE (decisión 2026-10-08)

El checador es el **primer módulo separado del CRM**: repositorio propio, base propia, despliegue
propio, dirección propia. Vendible solo; conectable al CRM; quitable sin dejar rastro. Objetivo
declarado por el usuario: trabajar por módulos independientes que se conectan al CRM, para poder
quitarlos (cliente que solo quiere CRM) o ponerlos después, y vender el checador por separado.
Quien no tiene cuenta en el CRM no la necesita: cuenta o PIN del checador.

- **Multitenant desde la primera línea:** una sola aplicación y una sola base para todas las empresas,
  con `empresa` como columna obligatoria en toda tabla (modelo base `TenantModel` + manager que filtra
  siempre + middleware que resuelve la empresa por sesión/subdominio + pruebas automáticas de
  aislamiento). Alta de empresa en segundos, demos gratis, un solo despliegue. Lo que protege la
  evidencia no cambia: libro de solo inserción con permisos MySQL (INSERT/SELECT sin UPDATE/DELETE),
  **una cadena de huellas por empresa**, exportación completa por empresa en formato abierto. Si un
  cliente grande exige instancia propia, el mismo código corre solo con una variable.
- **Stack:** Django 5 + MySQL 8 (base `checador` en el motor compartido `crm-mysql`, usuario propio con
  grants por tabla), Gunicorn, Docker Compose, nginx del host + Let's Encrypt, PWA con service worker
  (offline), WebAuthn/passkeys para dispositivo registrado. Mismo lenguaje y estilo visual del CRM.
- **Integración con el CRM (opcional, ambas direcciones, por API con token por empresa):**
  CRM → checador: entrada única (SSO por token, mismo esquema del portal), sitios de clientes y
  visitas del calendario para geocercas, alta automática de trabajadores desde usuarios.
  Checador → CRM: "Iniciar mi día" llama al checador; jornadas válidas alimentan eficiencia y empleado
  del mes; tarjetas en Mi día (solicitudes, horas extra, excepciones). El contrato del evento de marca
  se publica desde la Fase 2 (también sirve para dispositivos físicos y terceros en la Fase 5).
- **Infraestructura (VPS 82, verificado 2026-10-08):** 2.5 GB de RAM libres, 172 GB de disco, carga
  baja, NTP sincronizado, docker 29 / compose 5. El checador necesita ~400 MB (web + worker de
  cierres/notificaciones). Puertos locales libres a partir de 8020. Reusar el portal para el alta.
- **Nombre: TimeSure** (decisión del usuario 2026-10-08). Una sola palabra, dos mayúsculas; sin
  sufijos ("MX", "Pro") ni deformar la escritura. Repo `timesure`; base `timesure`; dirección de
  pruebas `timesure.82-223-44-29.nip.io` hasta tener dominio.
  Verificado: no existe producto de software con ese nombre; `timesure.mx`, `timesure.com.mx`,
  `.app` e `.io` LIBRES (registrar .mx y .com.mx esta semana); `timesure.com` registrado en 2002,
  sin sitio y con vencimiento pasado (2026-08-05): vigilar por si cae.
  **Marca:** registrar en el IMPI como marca MIXTA (nombre + logotipo con elemento propio) antes del
  lanzamiento; búsqueda previa en MARCANET; nombre descriptivo = protección "débil" en texto puro,
  por eso el logo y la marca mixta. Lema en español bajo el logo: "Registro de jornada con prueba"
  (o "Tu jornada, con evidencia"). "by IAMET" opcional como respaldo en portada y contratos, nunca
  en el nombre.

### 6c. Diseño y marca (decisiones 2026-10-08, hechas en pruebas)
- **Pantalla de acceso v3** (desplegada): fondo claro con luces difusas verde agua, logotipo arriba del
  eslogan a la izquierda, tarjeta blanca de inicio a la derecha; el bloque de texto se alinea con los
  bordes del contenido de la tarjeta. Variante de paneles (teléfono + tarjeta verificada) guardada en
  `entrar_paneles.html` (`?v=paneles`) y foto `fondo-oficina.jpg`: borrar cuando el usuario confirme.
- **Eslogan de portada:** "Cada minuto, en su lugar." Bajada: "Registro de jornada inalterable para
  equipos que trabajan en oficina, en campo o en casa." El lema de marca "Registro de jornada con
  prueba" se conserva como descripción corta del producto.
- **Tipografía:** Inter (OFL), servida desde el propio servidor (`core/static/core/fonts/`), "Time" en
  `#1F2A30` y "Sure" en `#1FA2A6`. Se descartaron Space Grotesk (no convenció) y San Francisco
  (licencia de Apple, no se puede servir en web).
- **Isotipo final:** T con el reloj en la unión, barra negra por debajo con corte diagonal, tronco y
  reloj verde agua, manecillas negras a las 10 y a la 1 (se leen como palomita). Fuentes en
  `timesure/marca/` (SVG claro/oscuro, favicon SVG+PNG, apple-touch-icon, `parametros.json`,
  `laboratorio.html` para explorar variantes). En la app: `core/templates/core/_marca.html`.
  Favicon = tesela verde con el dibujo en blanco.
- **Interior (2026-10-09, desplegado en pruebas):** widgets flotantes sin borde sobre fondo con luces
  verde agua; barra lateral turquesa oscura (#11696D→#0A4B4E) plegada a iconos, crece encima del
  contenido al pasar el cursor o se fija con el botón (se recuerda); el logo original va intacto en
  una placa blanca que mide lo que mide el nombre. Sin liquid glass (decisión: página ligera).
  **Píldora superior** centrada y de una sola superficie (blanca con velo turquesa): estado · reloj
  del servidor con segundos · un solo botón con la acción que toca (Entrada/Salida/Reanudar).
  Tocar estado o reloj abre un panel con acciones secundarias (Pausa, Nueva incidencia, Avisos) y el
  resumen del día. REGLA: la píldora es solo sobre la jornada de hoy; lo demás vive en la barra.
  Prototipo de caras por estado (fuera/dentro/pausa/fuera del sitio/alerta/sin señal), confirmación
  dentro de la píldora con hora y huella, y modo sin señal (`?demo=…` en la URL); la Fase 3 lo
  conecta con marcas reales. Teléfono: píldora con logo+estado+hora, barra inferior flotante con
  Marcar al centro y hoja "Más". Secciones navegables con marcadores por fase (`/s/<clave>/`).
- **Píldora, reglas cerradas (2026-10-09):** 3 piezas (estado · reloj · acción); botón derecho siempre
  Entrada/Salida en la misma posición, izquierdo Pausa/Reanudar en tono suave; Salida pide confirmación
  (con aviso si es antes del horario); confirmación corta (título + hora) que toma el color del estado
  destino y se desvanece sobre la píldora ya cambiada (la huella va al panel); estado "Jornada
  terminada" con contador congelado (verde completa / rojo incompleta); reentrada continúa el tiempo;
  pausas descontadas; una alerta a la vez (primero ayer, luego hoy); retardo en rojo hasta justificar;
  lo pendiente de aprobación = degradado rojo suave a la izquierda fundido con el color del estado
  (nunca un cuarto color); la conexión es un indicador aparte (Sin señal / N por enviar / Enviando),
  nunca sustituye al estado laboral; justificaciones (salida de ayer, llegada tarde, salida anticipada)
  en tarjeta modal: hora propuesta, tipo, motivo, evidencia; la marca original nunca cambia, solo se
  registra algo nuevo si el supervisor aprueba. Tolerancia de retardo y horarios salen de la Fase 2.
- **Inicio: decisión pendiente de aplicar (2026-10-09).** La versión actual (7 tarjetas con datos de
  ejemplo) está sobrecargada: mezcla lo del trabajador con lo del equipo, todas las tarjetas pesan
  igual y hay demasiados números. Acordado: el inicio se adapta al rol, máximo 4 bloques, un solo
  bloque de color (el verde), globos solo si > 0, tarjetas vacías no se muestran.
  · Trabajador: tu día + justificaciones (si hay) + avisos. Casi vacío es correcto.
  · Supervisor/RH: tu día en franja delgada + una tarjeta de equipo (resumen + barra de proporción) +
    "Por atender" (faltan por marcar y por aprobar en una sola lista por urgencia) + avisos.
  · Administrador: la versión completa (la actual, depurada). Se construye PRIMERO y de ahí se derivan
    las otras dos quitando bloques, no al revés. Repasar versión por versión después.
- **PANTALLA PRINCIPAL CERRADA (2026-10-12): "Sucursal, hoy" (variante E).** El usuario cambió de la lista
  (2026-10-09) a un diseño más visual tomado de su referencia: cabecera en la misma fila que la píldora
  (izq.: nombre de la empresa + fecha + selector de centro; der.: Hoy / Semana / Quincena), una tarjeta
  con 4 cifras (presentes, retardos, sin marca, horas extra) + barra de proporción, y dos listas:
  "Faltan por marcar" (Avisar; justificados en gris con etiqueta) y "Por aprobar" (Rechazar/Aprobar).
  El bloque mide exactamente la ventana (sin scroll de página); cada lista hace scroll por dentro con
  borde desvanecido. Semana/Quincena cambian cifras a asistencia %, retardos, faltas, extras.
  La lista completa de trabajadores (entrada/salida por color + catorcena) sigue en `?inicio=lista`:
  es a donde se llega al tocar "42 de 50" o "5 sin marca". Datos de muestra; sin lógica (Fase 3/4).
  En local, sin subir a pruebas hasta que el usuario lo ordene. `?muchos=1` prueba el scroll.
- (Histórico) **Decisión del 2026-10-09: "Asistencia" como lista.** El sistema es
  ante todo para RH y para quien quiera saber dónde está la gente. Se descartan las variantes de inicio
  (7 tarjetas, A tres respuestas, B relato, C tríptico, D mosaico); quedan archivadas en
  `core/templates/core/inicio_*.html` accesibles con `?inicio=completo|a|b|c|d` por si sirven para un
  director. "Jornadas" desaparece del menú: es esta pantalla.
  · **Vista Hoy:** lista de trabajadores agrupada por centro; por fila: nombre, turno, dos puntos
    (entrada / salida) con color: verde = marcó, gris = aún no, ámbar = tarde, rojo = sin marca pasada
    la hora, azul = justificado (permiso/incapacidad); columna "Hoy" con el detalle en texto; resumen
    arriba (dentro / retardo / sin marcar / ya salieron); búsqueda por nombre y filtro por centro.
  · **Vista Catorcena:** misma lista, 14 casillas por fila (una por día) con color asistió / retardo /
    falta / justificado / descanso, hoy resaltado, total de asistencias a la derecha, "catorcena anterior".
  · Tocar un nombre abre su día / su catorcena con horas exactas (Fase 4).
  · Datos: la vista Hoy se llena desde la Fase 3 (marcas); la Catorcena necesita la Fase 4 (retardos,
    faltas). Hoy es solo diseño con datos de muestra, sin lógica.
  · Se conservan la píldora (para el propio usuario) y "Por atender" como campana con contador arriba.
- **DISEÑO COMPLETO DE TODAS LAS SECCIONES (2026-10-12, en local, listo para subir):**
  · **Mi jornada**: mismo patrón que la principal (cabecera en la fila de la píldora, 4 cifras, línea
    del día con trabajado/pausa/ahora, dos bloques con scroll interno: Mis marcas con huella y
    constancia, Mis solicitudes con estado y "volver a enviar"); Semana/Catorcena con tira de días.
  · **Incidencias**: bandeja (izq) + detalle de la seleccionada (der) estilo correo; el detalle
    compara "La solicitud" vs "Lo que dice el libro" y explica el efecto de aprobar; controles por
    tipo (horas a aprobar con aviso de tope semanal; goce de sueldo en permisos); Resueltas muestra la
    resolución con huella y que no se edita, solo se corrige encima.
  · **Reportes**: SIN cifras del día (forma distinta, misma cabecera): 5 tipos como pestañas
    (Jornadas, Horas extra, Incidencias, Cumplimiento por regla legal, Expediente de inspección),
    filtros periodo/centro/trabajador/formato (PDF, Excel, CSV, Nómina), tabla con encabezado y total
    fijos; Exportar y Programar envío. "Ver" sustituye la tabla por la jornada de esa persona (misma
    vista que Mi jornada, con Hoy/Semana/Catorcena y Exportar) y "Volver a reportes".
  · **Evidencia** (rediseñada por otro agente el 2026-10-12, revisada y aceptada): tarjeta de 4
    cifras (Estado íntegra, registros, último cierre, huella), Libro cronológico con hora servidor/
    captura, tipo con color, huella y anterior apiladas, fila resaltada si se sincronizó tarde;
    Cierres y custodia; Verificar (huella/folio → registro auténtico + verificación completa).
  · **Administración** = administración total: menú propio (Organización / Personas / Reglas /
    Conexiones). Apartados: Empresa (datos fiscales, periodo de cierre, aviso de privacidad y
    consentimientos), Centros, Horarios y turnos (con versión y vigencia; histórico en gris),
    Trabajadores (lista + ficha con acceso/consentimiento/historial), Perfiles de marcación (4 de
    fábrica + crear/editar/duplicar/eliminar: desde dónde marca, ubicación exigida, identidad, sin
    señal), Roles y permisos (matriz + crear/editar/eliminar con alcance; límites duros no editables;
    Administrador y RH no se eliminan), Usuarios y accesos (cuentas con rol, centros, identidad,
    vinculada al trabajador; invitación por correo; suspender/eliminar; siempre ≥1 admin), Tipos de
    incidencia, Parámetros legales por año 2026-2030 (los de ley no se editan; políticas sí; fila
    STPS por cargar), Dispositivos y quioscos (vincular con código; "Abrir modo quiosco"),
    Integraciones (CRM, nómina, API, custodia). Todo con crear/editar/eliminar y nota de vigencia.
  · **Cuenta**: perfil, avisos, seguridad (contraseña, llaves de acceso, sesiones, SSO), mi registro
    (consentimiento, descargar mis datos, constancias), cerrar sesión.
  · Regla de formas: mismo esqueleto en todas (cabecera + píldora + tarjetas + botones + colores de
    estado + scroll interno); la disposición de abajo cambia según la pregunta de cada pantalla.
  · Caché: el CSS lleva `?v=<mtime>` en DEBUG (TS_ESTATICOS_V) para que Brave no muestre versiones viejas.
  · HECHO 2026-10-12: "Marcar" salió del menú y de las secciones; el botón central del teléfono abre
    el panel de la píldora. El quiosco/tablet compartida se hará después como un PERFIL distinto
    (para que todos marquen en una tablet sin tener muchas cuentas). Cuenta ajustada a la ventana
    (perfil + preferencias | seguridad con actividad reciente | mi registro con constancias).
  · SUBIDO A PRUEBAS 2026-10-12 (commit b185820): todo el diseño del interior. Sigue: FASE 2.
- **Pendiente de diseño:** quitar el reloj duplicado del widget "Tu estado" (poner ahí el horario de
  hoy) y decidir si "Marcar entrada" queda en el widget o solo en la píldora; "Qué sigue"/"Versión"
  se van cuando entre contenido real; velo detrás del panel en teléfono; "¿Olvidaste tu contraseña?"
  real en Fase 2. Borrar `entrar_paneles.html` + `fondo-oficina.jpg` cuando el usuario confirme.


## 5b. Fases reordenadas (producto independiente)

| Fase | Entregable | Días |
|---|---|---|
| 1 Infraestructura y andamiaje | Repo `timesure`, proyecto Django multitenant (TenantModel, manager, middleware, pruebas de aislamiento), base en crm-mysql con grants, Docker/compose, vhost + HTTPS, CI de deploy, estilo visual portado, acceso (cuenta/PIN, passkeys, SSO desde el CRM), alta de empresa desde el portal, contrato de integración | 2–3 |
| 2 Núcleo RH | Empresas, centros, horarios/turnos con vigencia, trabajadores (sin cuenta CRM), perfiles de marcación, tipos de incidencia, parámetros regulatorios 2027–2030, roles configurables con límites duros, consentimiento | 3 |
| 3 Evidencia y marcación | Libro primero (cadena serializada, huellas canónicas versionadas, dos sellos, pruebas de concurrencia y sabotaje); web, PWA offline obligatorio, quiosco PIN+foto, QR/NFC; motor de validación; dispositivo registrado | 5 |
| 4 Jornada e incidencias | Cálculo por año, retardos, faltas, omisiones, descansos, horas extra detectadas vs autorizadas, solicitudes, aprobación segregada, correcciones por capas | 4 |
| 5 Control, expediente y custodia | Cierres, reportes, expediente PDF+JSON, verificador, copia al trabajador con QR, depósito externo inmutable, tablero, exportación neutra | 4 |
| 6 Integración con el CRM | Iniciar mi día, calendario/clientes, eficiencia, tarjetas en Mi día | 1–2 |
| 7 Bajo demanda | Conectores de nómina, NOM-151, relojes físicos vía API, biometría, geocercas polígono | según cliente |

Total fases 1–6: **19 a 21 días hábiles**.

## 5c. Fase 1 — HECHA 2026-10-08

Repo privado `github.com/DiegoRiv7/timesure` (rama `main`; el VPS lo lee con deploy key de solo
lectura). Django 5.2 multitenant por columna, seguro por defecto: `TenantManager` exige empresa
(consulta sin empresa = error), `objects.todas()` explícito, `TenantModel` asigna/valida empresa,
middleware fija la empresa del usuario. 14 pruebas automáticas (aislamiento, acceso con límite de
intentos, SSO de un solo uso) corren en la imagen antes de cada despliegue. Usuario propio por
correo; empresa nula = staff global; roles base por empresa. SSO desde el CRM por token firmado
(secreto por empresa, 90 s, un solo uso). Contrato del evento de marca en
`docs/CONTRATO_EVENTO.md`. Identidad TimeSure (acceso de dos paneles, barra lateral, isotipo).
Despliegue: imagen `timesure:<sha>` sin root, contenedor `timesure-web` en 127.0.0.1:8020 sobre
`crm-mysql` (base `timesure`; `u_timesure_migra` con DDL, `u_timesure` sin DDL y con permisos por
tabla vía `deploy/grants.sh`, listo para dejar el libro en solo inserción), nginx con HSTS,
nosniff, X-Frame DENY y límite de intentos en /entrar/, Let's Encrypt. `deploy/instalar.sh`,
`deploy/deploy.sh` (pull → build → pruebas → up → grants → salud; no despliega si fallan las
pruebas). Consumo: ~90 MB. Verificado en vivo: salud, cabeceras, login/logout en navegador,
u_timesure no puede crear tablas. Empresa `iamet` creada con admin jafet.rivera@iamet.mx; staff
global staff@timesure.mx. Credenciales en la Mac: `~/.iamet-deploy/timesure_creds.txt`.
Pendiente de Fase 1: passkeys (dispositivo registrado) se construyen en la Fase 3 con la marcación.

## 5d. Fase 2 — Núcleo RH (EN CURSO: 2/3 hecho y desplegado 2026-10-12)

Commits `f7034ee` (modelos, semillas, 18 pruebas) y `c49d26f` (Administración con lógica real),
ambos en pruebas. Todo lo que se configura queda con vigencia y con quién lo cambió; nada se borra.
- **App `rh`:** `Centro`; `Horario` + `HorarioVersion` (cada cambio es una versión nueva con
  `vigente_desde`; `version_vigente(fecha)` devuelve la que aplicaba ese día); `PerfilMarcacion`
  (canales, ubicación exigida, precisión GPS, radio, identidad, offline; 4 de fábrica); `Trabajador`
  (número único por empresa, PIN de quiosco cifrado, alta y baja con fecha y motivo, `horario_en` y
  `perfil_en` por fecha); `AsignacionHorario`/`AsignacionPerfil` con vigencia; `TipoIncidencia` (7 de
  fábrica); `ParametroLegal` (ley 2026–2030 fija por año: jornada semanal 48→46→44→42→40, extra
  9/9/10/11/12 por semana, 3→4 por día; políticas de empresa versionadas: tolerancia 15 min, 3
  retardos = 1 falta); `AvisoPrivacidad` (huella SHA-256) y `Consentimiento` (solo inserción).
- **Roles y permisos** (`core/permisos.py`): 8 permisos por rol, alcance centro/centros/empresa,
  roles de fábrica no se borran, y límites duros fuera de cualquier rol: todos marcan su jornada,
  nadie edita ni borra una marca, nadie aprueba sus propias solicitudes ("ni el jefe").
- **Bitácora `core_cambio`** de solo inserción (grants MySQL + guardas en el modelo) con usuario,
  antes/después y motivo en cada acción de Administración.
- **Semillas** (`manage.py sembrar`, idempotente; corre en el entrypoint y en `crear_empresa`).
- **Administración** (`/administracion/`, 16 pantallas con el diseño ya aprobado): empresa (datos,
  periodo de cierre, aviso versionado y quién lo firmó), centros, horarios (nueva versión por cambio),
  trabajadores (filtros, PIN, horario y perfil con vigencia, consentimiento en papel, baja), perfiles
  (duplicar), roles, usuarios y accesos (invitación pendiente, suspender/reactivar/cerrar sesiones,
  mínimo un administrador, nadie se suspende a sí mismo), tipos de incidencia, parámetros (la ley no
  se edita; las políticas se versionan). Dispositivos e integraciones son marcadores (Fases 3 y 6).
- **Tenancy:** `TenantQuerySetPerezoso` permite declarar ModelForms sin empresa activa y sigue
  exigiendo empresa al evaluar; `TenantManager.none()`.
- 36 pruebas en total (aislamiento, vigencias, PIN, consentimiento, permisos 403, bitácora, mínimo
  un admin, rol de fábrica, ley no editable).
- **Falta para cerrar la Fase 2 (3/3):** correo de invitación y restablecer contraseña (requiere
  SMTP/Resend en pruebas); conectar la pantalla principal, la lista de Asistencia y los selectores
  de centro a los datos reales de `rh`; revisión en móvil de Administración; consentimiento digital
  del trabajador (firma desde su cuenta o el quiosco) entra junto con la marcación en la Fase 3.

## 5e. Fase 3 — Libro de evidencia (1/3 HECHO 2026-10-13, commit 28dd1af)

El libro existe, está encadenado y se verifica. Todavía sin pantallas: lo que sigue es la marcación.
- **`rh_libro`**, una sola bitácora de solo inserción por empresa: `seq` consecutivo sin huecos,
  `uuid`, `tipo`, `trabajador`, los dos sellos (`ts_captura` del dispositivo y `ts_servidor`),
  `actor`, `origen`, `contexto`, `datos`, `ref_seq`, `estado`, `hash_prev`, `hash`, `version_hash`.
- **Huella**: SHA-256 sobre los campos en orden fijo, con serialización canónica versionada `ts-1`
  (claves ordenadas, sin espacios, UTF-8, fechas UTC ISO-8601 con milisegundos, decimales como
  texto) y el separador escapado para que dos juegos de campos distintos no den la misma cadena.
  Documentada en `timesure/docs/LIBRO_HUELLA.md` con ejemplo reproducible, para que un verificador
  externo la rehaga sin ver nuestro código.
- **Inserción serializada**: candado en `rh_libro_cabeza` (`SELECT ... FOR UPDATE`) + la última
  entrada real como fuente de verdad + restricción única `(empresa, seq)` + reintentos. Ni con un
  motor sin bloqueo de filas se bifurca la cadena. Probado con 12 hilos escribiendo a la vez.
- **Dos sellos**: si el reloj del dispositivo se aparta más del umbral (política `desfase_reloj`,
  5 min de fábrica), la entrada queda en `excepcion` y la hora capturada se conserva: nunca se
  "corrige".
- **Verificador**: `manage.py verificar_libro` señala huecos, huellas alteradas y eslabones rotos,
  y devuelve código 1. Probado en vivo alterando una fila a mano en la base.
- **Inmutabilidad real**: `rh_libro` con grants SELECT+INSERT; UPDATE y DELETE rechazados por MySQL
  (comprobado en el servidor). `rh_libro_cabeza` sí tiene UPDATE a propósito y alterarla no permite
  bifurcar nada.
- **Ya entra al libro**: cada cambio de configuración de Administración y cada consentimiento.
- 25 pruebas nuevas (64 en total), entre ellas cuatro de sabotaje (alterar contenido, alterar hora,
  borrar una fila, borrar y reescribir el eslabón para taparlo) y una de concurrencia.
- **Fase 3 (2/3) HECHA 2026-10-14 (commit 8b8bcfc): la marcación real.** `rh/marcacion.py` es el
  motor: la jornada se calcula LEYENDO el libro, no de un contador aparte. Máquina de estados
  fuera/dentro/pausa/terminado, pausas descontadas, reentrada que continúa el tiempo del día, y
  retardo con la tolerancia vigente ese día (publicar mañana una más estricta no crea un retardo de
  hoy). La jornada se identifica por su fecha guardada en cada marca, así que el turno nocturno no se
  parte a medianoche. **Todo intento entra al libro**: lo rechazado queda con `estado='rechazada'`,
  su motivo y la distancia medida; no cuenta para la jornada, pero es evidencia. Las reglas salen del
  perfil: canal permitido, ubicación exigida (geocerca con distancia real, sitio de cliente que
  guarda dónde fue, o ninguna) y precisión mínima del GPS. API `GET /api/jornada/` +
  `POST /api/marcar/` (422 con el motivo). La píldora dejó de simular: marca contra el servidor, pide
  ubicación solo si el perfil la exige, alinea su reloj con el del servidor y enseña el motivo del
  rechazo en el mismo sello; con `?demo=` sigue simulando para enseñar estados. 26 pruebas nuevas
  (90 en total); cada escenario verifica además que la cadena siga íntegra. Probado en vivo: entrada,
  pausa y salida desde el navegador quedaron encadenadas y el verificador las da por íntegras.
- **Fase 3 (3/3) HECHA 2026-10-14 (commits aa9b951, dda02e5, 62b553d).**
  **Sin señal:** la marca se guarda en el teléfono y se envía sola al volver la conexión; cuenta a la
  hora del botón, no a la de llegada. El reloj del aparato al enviar se compara con el del servidor,
  así que una demora por falta de red se anota y un reloj alterado deja la marca en excepción. Cada
  marca en cola lleva identificador: reenviarla no la duplica.
  **Quiosco:** el aparato se identifica con su token (se registra en Administración y se vincula una
  vez); la persona, con número y PIN, más foto si su perfil pide identidad estricta. La foto vive en
  disco y su huella entra al libro en una entrada que apunta a la marca. Un PIN equivocado también
  queda registrado. El teclado es numérico y los números llevan letras, así que la búsqueda tolera
  guiones y mayúsculas y, si hay empate, no adivina.
  **Pantalla principal con datos reales** (`rh/tablero.py`): presentes, retardos, sin marca, horas
  extra, barra, quién falta por marcar y «Por revisar» con los intentos rechazados y las marcas con
  el reloj desfasado. Semana y quincena calculan asistencia, retardos, faltas y extra.
  **`manage.py demo`** monta una empresa de demostración con historia real generada por el motor.
- **Dos fallos encontrados con los datos de demostración y corregidos:**
  1. Una jornada de un día pasado sin salida marcada seguía sumando hasta hoy e inventaba horas extra
     (343 h en una semana). Ahora se corta al terminar su duración normal desde la entrada y queda
     marcada como `sin_salida` para que un supervisor la resuelva.
  2. **Solo en MySQL:** las marcas con coordenadas rompían la verificación (126 de 322 entradas).
     Un float no sobrevive igual a todos los motores. Ahora ningún decimal entra al libro como
     número: se guarda como texto, igual que se firma. Documentado en LIBRO_HUELLA.md.
- **Receptor del reloj checador físico HECHO 2026-10-14 (commit 21f3e10), adelantado de la Fase 5**
  porque el modelo de venta es sistema + checador. `rh/adms.py` implementa el protocolo ADMS/Push de
  ZKTeco y compatibles (`/iclock/cdata`, `/iclock/getrequest`, `/iclock/devicecmd`). El aparato habla
  solo, así que no hay que abrirle puertos y aguanta quedarse sin red. Se identifica únicamente con
  su número de serie, por eso hay que darlo de alta antes (serie desconocida = 503). Lo que manda
  entra al mismo libro con las mismas reglas: el perfil debe permitir el canal «api» o se rechaza, y
  la forma en que la persona se identificó (huella, rostro, tarjeta) queda registrada, que es lo que
  da valor probatorio. La tecla equivocada no rompe la jornada. Reloj adelantado = excepción; marca
  guardada sin red = demora anotada. Reenviar no duplica. 15 pruebas.
  **PENDIENTE DE INSTALACIÓN:** el vhost redirige HTTP a HTTPS y muchos firmwares viejos no siguen
  redirecciones ni hablan HTTPS. Si el aparato no conecta: actualizar firmware, o abrir HTTP plano
  solo para `/iclock/` y solo desde la IP fija del cliente (cambio de nginx, con orden explícita).
- **Decisión comercial 2026-10-14:** tres paquetes. Sistema solo (oficina), sistema + checador físico
  (planta, el cliente compra el aparato y nosotros integramos), y sistema + quiosco móvil (obra y
  campo, el teléfono del supervisor como quiosco de cuadrilla). El PIN con foto queda disponible
  siempre, porque la ley obliga a tener alternativa no biométrica. **La biometría NO es obligatoria**
  por ley: la STPS aún no publica las disposiciones técnicas. Recomendado estandarizar en un equipo
  multibiométrico (rostro + huella + tarjeta, ~3,500 MXN) porque los lectores de solo huella fallan
  con manos de planta y obra.
- **Fase 4 (jornada e incidencias) — HECHA 2026-10-14, desplegada en pruebas.**
  `rh/incidencias.py`: pedir, resolver, cancelar. Cada paso entra al libro antes de que nadie lo
  mire. Al aprobar algo que cambia el cálculo del día entra una entrada `correccion` que apunta a la
  marca original (`reemplaza_seq`); **la marca original nunca se edita ni se borra** y el motor lee
  las dos. Límite duro que ningún rol levanta: quien pide no aprueba, y nadie resuelve una solicitud
  sobre su propia jornada, ni el administrador de la empresa.
  Pantallas: `/s/incidencias/` (bandeja con el detalle de la solicitud al lado de lo que dice el
  libro de ese día) y `/s/mi-jornada/` (hoy / semana / catorcena, línea del día, cada marca con su
  huella y su origen, y las solicitudes propias). Los botones de justificar de la píldora ya crean
  solicitudes de verdad (`POST /api/justificar/`): llegada tarde, salida anticipada y reponer la
  salida de un día que quedó abierto, con evidencia opcional. 167 pruebas.
  Tres defectos que salió a buscar la propia construcción: olvidar la salida secuestraba el día
  siguiente (la jornada abierta de ayer sólo absorbe marcas hasta su tope); se podía pedir reponer
  una marca que ya existía, duplicando la jornada; y una cuenta sin trabajador ligado veía una
  píldora de marcación que no le tocaba.
- **Fase 5 (reportes) — HECHA 2026-10-14, desplegada en pruebas.** `rh/reportes.py` + la pantalla
  de Reportes con datos reales. Cinco reportes por periodo y centro: jornadas (horas, retardos,
  faltas, con detalle día por día de cada persona), horas extra (detectadas contra autorizadas),
  incidencias (con la huella de la resolución), cumplimiento (siete reglas medidas contra los topes
  de ley VIGENTES del periodo, leídos de ParametroLegal: 48 h en 2026, 46 en 2027, sin tocar
  código) y el expediente de inspección (ZIP con todo lo anterior más cada marca con sus dos
  relojes y su huella, el certificado de integridad y la receta de la huella, para que un perito
  verifique sin este sistema). Exportación a CSV y, en las dos descargas, permiso «reportes» y
  constancia en el libro. Carga en bloque: 5 consultas para una quincena completa, con una prueba
  que falla si vuelven a crecer con la gente. 202 pruebas.
- **Biometría y amarre firmado — 2026-10-15.** Decisión confirmada: TimeSure no guarda plantillas
  biométricas; la huella vive en el reloj y el responsable de ese dato es el patrón. Lo que vale
  como prueba es la marca con `identidad` (huella/rostro/tarjeta) por evento, encadenada. **Ojo al
  venderlo:** el checador SÍ guarda una plantilla —no la imagen, pero sí dato biométrico sensible—,
  así que el cliente sigue necesitando el consentimiento expreso de su gente; lo que se dice es
  «nuestro sistema no guarda tu huella», no «aquí nadie guarda biométricos».
  Se cerró el único eslabón sin firmar: el amarre entre el número del reloj y el trabajador. Ligar,
  desligar, importar y el amarre automático por número parecido entran al libro; el automático nace
  **sin confirmar**, se señala en pantalla y sus marcas llevan `enlace: sin confirmar`. 214 pruebas.
- **Fase 6 (Evidencia + cierre de periodo) — HECHA 2026-10-15, desplegada en pruebas.**
  `rh/cierres.py` + la pantalla de Evidencia con datos reales (libro, cierres y custodia, verificar).
  Sellar una quincena calcula su **huella raíz** y emite una constancia en texto para guardar FUERA
  del sistema: ese papel es la custodia, porque si alguien altera el pasado el recálculo deja de
  coincidir con lo que el patrón ya tiene en la mano. Dientes: no se aprueba una corrección sobre un
  periodo sellado (hay que reabrir con motivo y volver a sellar, y la raíz cambia a propósito); una
  marca que llega tardísima a un periodo sellado queda en excepción en vez de mover un total
  entregado; no se sella un periodo sin terminar, con solicitudes pendientes, sobre cadena rota ni
  encimado. 240 pruebas.
  **Ya no queda ninguna pantalla con datos de muestra salvo Cuenta** (contraseña y dispositivos de
  confianza) y la vista de Jornadas para supervisor, que no tiene plantilla propia.
- **Copia al trabajador, Cuenta y passkeys — 2026-10-15.** Tres huecos del plan, cerrados:
  · **Copia al trabajador con QR** (`rh/constancias.py`): su periodo con la huella que lo resume y
    un QR que lleva a una página pública que recalcula y dice si sigue cuadrando. No muestra nombre
    ni horas. Es lo que protege al trabajador incluso del que administra el sistema.
  · **Expediente**: lleva carátula HTML imprimible. Sigue sin motor de PDF en el servidor, a
    propósito: lo que vale como prueba son los CSV.
  · **Cuenta**: nombre, teléfono, cambiar contraseña, cerrar otras sesiones y su actividad en el
    libro. Se fueron los campos que no guardaban nada.
  · **Passkeys FUERA**: la opción «identidad reforzada» prometía una llave en el dispositivo que
    nunca se implementó, y venía puesta de fábrica en los perfiles Campo y Remoto. Se quita hasta
    que exista. Queda como «bajo demanda».
  Dos defectos encontrados: los avisos (`messages`) sólo se pintaban dentro de Administración, así
  que todo lo que decían Incidencias, Reportes, Evidencia y Cuenta se escribía y nadie lo veía; y
  tres comentarios de plantilla se imprimían en la página ({# #} en Django es de una línea).
  263 pruebas.
- **Del plan, lo que queda sin hacer a propósito:** depósito externo WORM (la constancia del cierre
  cubre la manipulación; el desastre es respaldo y va en el endurecimiento), expediente en PDF
  (el ZIP de CSV es mejor prueba), passkeys, NOM-151 y conectores de nómina (bajo demanda).
- **Acuerdo de registro electrónico — 2026-10-16.** Revisando un aviso de la STPS para 2027 salió
  un requisito que NO cumplíamos: «acreditar el acuerdo entre patrón y trabajador para invocar el
  efecto de prueba plena». No es el aviso de privacidad (datos personales): es otro documento donde
  la persona reconoce que su jornada se lleva por este medio y acepta que los registros hagan
  prueba. Sin él, un registro impecable se puede discutir en juicio — que es justo lo que vendemos.
  Se generalizó el mecanismo que ya existía: `AvisoPrivacidad` ahora tiene `tipo`, cada documento
  su versión y huella, y firmar uno no firma el otro. Aparece en Empresa, la ficha del trabajador,
  el tablero, Cumplimiento (dos reglas con base legal distinta), el expediente y Mi jornada.
  **Falta que un abogado revise la redacción antes de que la firme alguien de verdad.**
- **Evaluación funcional de 64 capacidades — cerrada 2026-10-16.** Se evaluó el sistema contra una
  matriz que trajo el usuario: **52 cumplen, 8 parciales, 4 no**, dictamen **APTO**. El 15 y
  el 16 se cerraron ocho puntos: alcance por centro (era de seguridad: el rol prometía filtrar y no
  filtraba), clasificación de jornada diurna/nocturna/mixta con los topes del art. 61, calendario
  de festivos del art. 74, reparto de horas extra en dobles y triples (art. 68) más el trabajo en
  día de descanso (art. 75), vacaciones como tipo, y el respaldo PROBADO.
  Documento lleno en `timesure/docs/EVALUACION_FUNCIONAL.md`.
- **Lo que queda de la evaluación se declara «bajo demanda», con motivo.** Turnos rotativos,
  exportación a CONTPAQi (falta el layout del cliente), comparación con la nómina pagada,
  departamentos y áreas, marcar en varios centros, prenómina, series históricas y filtro por turno.
  Ninguna es exigencia de la LFT al software — el propio documento marca los Grupos 2 y 3 como
  capacidades de producto. **Tres dependen de algo externo:** la llave de Resend (avisos), el
  layout de CONTPAQi y de dónde leer lo pagado.
- **Sigue:** consentimiento digital firmado por el propio trabajador desde su pantalla, invitación
  por correo (falta la llave de Resend en pruebas) y el endurecimiento del servidor como fase
  final.
- **Antes del piloto de octubre:** montar `iamet-piloto` como empresa aparte, para que el libro real
  de IAMET arranque limpio el 01 de enero.
- **Llave del propio aparato y consentimiento de biométricos — HECHO 2026-10-20.** Lo propuesto en
  §3.11 como «reforzado» ya existe de verdad (`rh/llaves.py`, WebAuthn verificado a mano sobre
  `cryptography`): el teléfono de la persona firma la marca después de reconocerla por rostro,
  huella o el código del aparato, y **ningún dato biométrico llega al sistema**. Es una casilla del
  perfil (`llave_aparato`) que **se suma** a la identidad, no la sustituye, con la asignación por
  persona que ya daban los perfiles.
  - **En quiosco no aplica, por un hallazgo que cambió el plan:** el Face ID de una tablet
    compartida reconoce **una sola cara**, la de quien la configuró. Una llave por trabajador en
    una tablet compartida sería peor que un PIN, porque *parece* biométrico y la abriría la cara
    del supervisor. En tablet se queda PIN + foto al marcar. Decisión del usuario, 2026-10-20.
  - **Tres desviaciones conscientes respecto a §3.11:** (1) no hay tope de 2 aparatos —el tablero
    y la ficha muestran la lista, que es lo que delata una anomalía—; (2) el alta la hace la propia
    persona desde su sesión, no RH: exigir a RH significaría que nadie puede registrar su aparato
    su primer día, y una sesión abierta en su teléfono es tan confiable como su contraseña;
    (3) la llave **no** cierra la colusión voluntaria —si alguien presta su contraseña y su
    teléfono, ningún esquema lo impide—; lo que cierra es prestar nada más la contraseña.
  - **Consentimiento de biométricos:** tercer documento firmable, y hacía falta de verdad — el
    reloj de BajaNet lleva días guardando plantillas de huella sin que nadie haya firmado nada. Se
    le pide **sólo** a quien está dado de alta con huella en un reloj. Se puede **retirar**, y
    retirarlo significa algo: la firma deja de valer en todas las pantallas y el sistema dice de
    qué reloj hay que borrar su huella. **Falta que el abogado revise esta redacción también.**
  - **Vender el checador de huella en la mensualidad** quedó como idea del usuario (2026-10-20):
    el filtro técnico no es el precio sino que el equipo hable ADMS/push; el filtro de negocio es
    el plazo mínimo, porque el fierro se paga el día uno y se recupera en N meses.