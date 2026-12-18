/* ═══════════════════════════════════════════════════════════════════════
 * oportunidad_widget_v2.js — CÓDIGO NUEVO (desde 2026-06-09)
 *
 * Widget de Oportunidad INSTANCIABLE — Refactor Etapa 1.
 *
 * Reemplaza el bloque "Widget Detalle de Oportunidad" de crm_main.js
 * (líneas ~751-2041, congelado) y el markup singleton #widgetDetalle.
 * Cada oportunidad abierta es una INSTANCIA: un clon del <template>
 * #tplOppWidgetV2 (_widget_oportunidad_v2.html) con todo el estado y
 * los lookups scoped a su raíz (data-wo, cero ids → hasta 4 abiertas
 * a la vez, todas editables, integradas con widget_window.js).
 *
 * Contrato público que mantiene (ver mapa en memoria del proyecto):
 *   window.openDetalle(oppId)         — 17 llamadores externos
 *   window._woCurrentOppId / _woCurrentOppData — instancia con foco
 *   window.woSetCurrentOppId(id)      — se invoca al cambiar foco
 *   sessionStorage._crm_open_opp_id   — restaura al recargar
 *   ?open_opp=<id>                    — URL sync (crmWidgetUrl)
 *
 * Widgets satélite (siguen siendo singletons, se abren tras fijar foco):
 *   Drive (woAbrirGestorDrive), Conversación (woAbrirGestorConversacion),
 *   crear actividad (woAbrirWidgetCrearActividad), crear tarea
 *   (crmTaskAbrirCrear), todas-tareas (woAbrirTodasTareas), detalle tarea
 *   (crmTaskVerDetalle), actividad (woVerActividad), asistente
 *   (asistenteAbrir), cotizador (openCotizador/openEditCotizacion),
 *   confirm tipo (#widgetConfirmTipo), vincular proyecto (#wopVincularModal).
 *
 * Takeover: si este script carga y el <template> existe, window.openDetalle
 * apunta aquí y la línea-guard en el openDetalle legacy enruta los callers
 * internos (kanban/lista). Rollback: localStorage.setItem('opp_v2_off','1')
 * y recargar, o quitar el include/script.
 * ═══════════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    var MAX_INSTANCES = 4;

    var MES_NOMBRES = {
        '01': 'Enero', '02': 'Febrero', '03': 'Marzo', '04': 'Abril',
        '05': 'Mayo', '06': 'Junio', '07': 'Julio', '08': 'Agosto',
        '09': 'Septiembre', '10': 'Octubre', '11': 'Noviembre', '12': 'Diciembre'
    };
    var WO_PRODUCTOS = [['ZEBRA', 'Zebra'], ['PANDUIT', 'Panduit'], ['APC', 'APC'], ['AVIGILION', 'Avigilon'], ['GENETEC', 'Genetec'], ['AXIS', 'Axis'], ['SOFTWARE', 'Software'], ['RUNRATE', 'Runrate'], ['PÓLIZA', 'Poliza'], ['CISCO', 'Cisco'], ['SERVICIO', 'Servicio']];
    var WO_AREAS = [['SISTEMAS', 'Sistemas'], ['Recursos Humanos', 'Recursos Humanos'], ['Compras', 'Compras'], ['Seguridad', 'Seguridad'], ['Mantenimiento', 'Mantenimiento'], ['Almacén', 'Almacén']];
    var WO_MESES = [['01', 'Enero'], ['02', 'Febrero'], ['03', 'Marzo'], ['04', 'Abril'], ['05', 'Mayo'], ['06', 'Junio'], ['07', 'Julio'], ['08', 'Agosto'], ['09', 'Septiembre'], ['10', 'Octubre'], ['11', 'Noviembre'], ['12', 'Diciembre']];

    var instances = [];
    var focused = null;
    var instSeq = 0;
    var lastNotifiedOppId = null;   // último id pasado a woSetCurrentOppId

    /* ── Helpers ──────────────────────────────────────────────────── */

    function q(inst, name) {
        return inst.root.querySelector('[data-wo="' + name + '"]');
    }

    function esc(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function getInitials(name) {
        if (!name) return '?';
        var parts = name.trim().split(/\s+/);
        if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
        return parts[0].substring(0, 2).toUpperCase();
    }

    function csrf() {
        var inp = document.querySelector('[name=csrfmiddlewaretoken]');
        if (inp && inp.value) return inp.value;
        var m = document.cookie.match(/csrftoken=([^;]+)/);
        return m ? m[1] : '';
    }

    function notify(msg, type) {
        if (typeof window.toast === 'function') window.toast(msg, type || 'info');
        else console.warn('[oppV2]', msg);
    }

    /* ── Tienda en línea: confirmar antes de avisarle al cliente ──────
       Mover una venta de la tienda a En Tránsito, Equipo Recibido o
       Entregado ya no cambia el pedido del cliente por sí solo: aquí el
       vendedor confirma (o no). Así un clic equivocado no le manda al
       cliente un correo falso. */
    var TEXTO_ETAPA_TIENDA = {
        'En Tránsito': 'El pedido aparecerá como “En tránsito” y el cliente recibirá un correo.',
        'Equipo Recibido': 'El pedido aparecerá como recibido en almacén y el cliente recibirá un correo con la fecha de entrega (o de recolección).',
        'Entregado': 'El pedido aparecerá como entregado y el cliente recibirá un correo.'
    };

    function tiendaPreguntarEtapa(oppId, info, alTerminar) {
        if (!info || !info.pendiente) { if (alTerminar) alTerminar(false); return; }
        var etapa = info.pendiente;
        var prev = document.getElementById('tiendaConfirmarEtapa');
        if (prev) prev.remove();
        var m = document.createElement('div');
        m.id = 'tiendaConfirmarEtapa';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:99999;display:flex;align-items:center;justify-content:center;';
        m.innerHTML = '<div role="dialog" aria-modal="true" style="background:#fff;border-radius:16px;padding:1.75rem;max-width:420px;width:90%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.25);">' +
            '<div style="width:52px;height:52px;border-radius:50%;background:rgba(0,82,212,0.1);display:flex;align-items:center;justify-content:center;margin:0 auto 0.9rem;">' +
            '<svg width="26" height="26" fill="none" stroke="#0052D4" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.3 2.3c-.6.6-.2 1.7.7 1.7H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z"/></svg>' +
            '</div>' +
            '<h3 style="margin:0 0 0.4rem;font-size:1.1rem;font-weight:700;color:#1D1D1F;">¿Actualizar también el pedido en la tienda?</h3>' +
            '<p style="margin:0 0 0.35rem;font-size:0.88rem;color:#1D1D1F;">Pedido <b>' + esc(info.folio) + '</b> → <b>' + esc(etapa) + '</b></p>' +
            '<p style="margin:0 0 1.3rem;font-size:0.85rem;color:#86868B;line-height:1.5;">' + esc(TEXTO_ETAPA_TIENDA[etapa] || '') + '</p>' +
            '<div style="display:flex;gap:0.6rem;justify-content:center;flex-wrap:wrap;">' +
            '<button type="button" data-t-no style="background:#F2F2F7;color:#1D1D1F;border:none;padding:0.65rem 1.1rem;border-radius:10px;font-weight:600;font-size:0.88rem;cursor:pointer;">No, solo el CRM</button>' +
            '<button type="button" data-t-si style="background:#0052D4;color:#fff;border:none;padding:0.65rem 1.1rem;border-radius:10px;font-weight:700;font-size:0.88rem;cursor:pointer;">Sí, avisar al cliente</button>' +
            '</div></div>';
        document.body.appendChild(m);
        var hecho = false;
        function cerrar(ok) {
            if (hecho) return; hecho = true;
            m.remove();
            document.removeEventListener('keydown', tecla);
            if (alTerminar) alTerminar(ok);
        }
        function tecla(e) { if (e.key === 'Escape') cerrar(false); }
        document.addEventListener('keydown', tecla);
        m.querySelector('[data-t-no]').addEventListener('click', function () {
            notify('Solo se cambió el CRM; el pedido en la tienda sigue igual', 'info');
            cerrar(false);
        });
        var si = m.querySelector('[data-t-si]');
        si.addEventListener('click', function () {
            si.disabled = true; si.textContent = 'Enviando...';
            fetch('/app/api/oportunidad/' + oppId + '/tienda/confirmar-etapa/', {
                method: 'POST',
                headers: { 'X-CSRFToken': csrf(), 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ etapa: etapa })
            }).then(function (r) { return r.json(); }).then(function (resp) {
                if (resp.success) {
                    notify('Listo: la tienda actualizará el pedido y le avisará al cliente', 'success');
                    cerrar(true);
                } else {
                    notify(resp.error || 'No se pudo confirmar', 'error');
                    si.disabled = false; si.textContent = 'Sí, avisar al cliente';
                }
            }).catch(function () {
                notify('Error de conexión', 'error');
                si.disabled = false; si.textContent = 'Sí, avisar al cliente';
            });
        });
    }
    window.tiendaPreguntarEtapa = tiendaPreguntarEtapa;

    function pintarAvisoTienda(inst, d) {
        var wrap = q(inst, 'pipelineWrap');
        if (!wrap) return;
        var aviso = q(inst, 'tiendaAviso');
        var info = d && d.tienda;
        if (!info || !info.pendiente || d.solo_consulta) { if (aviso) aviso.remove(); return; }
        if (!aviso) {
            aviso = document.createElement('div');
            aviso.setAttribute('data-wo', 'tiendaAviso');
            aviso.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:8px 0 0;padding:8px 12px;border-radius:10px;background:#FFF7E6;border:1px solid #FFD591;font-size:0.82rem;color:#1D1D1F;';
            wrap.parentNode.insertBefore(aviso, wrap.nextSibling);
        }
        aviso.innerHTML = '<span>🛒 El pedido <b>' + esc(info.folio) + '</b> en la tienda todavía no está en <b>' + esc(info.pendiente) + '</b>; el cliente no ha sido avisado.</span>' +
            '<button type="button" data-t-act style="background:#0052D4;color:#fff;border:none;padding:6px 12px;border-radius:8px;font-weight:600;font-size:0.8rem;cursor:pointer;white-space:nowrap;">Actualizar pedido en la tienda</button>';
        aviso.querySelector('[data-t-act]').addEventListener('click', function () {
            tiendaPreguntarEtapa(inst.oppId, info, function (ok) { if (ok) load(inst, inst.oppId); });
        });
    }

    function getEtapasForTipo(tipo) {
        var cfg = (window._CRM_CONFIG && window._CRM_CONFIG.etapasPipeline) || {};
        var pipelineData = cfg[tipo];
        if (pipelineData && pipelineData.length) {
            return pipelineData.map(function (e) { return e.nombre; });
        }
        if (tipo === 'proyecto') {
            return ['Oportunidad', 'Levantamiento', 'Base Cotización', 'Cotizando', 'Enviada', 'Seguimiento', 'Vendido s/PO', 'Vendido c/PO', 'Cotiz. Proveedor', 'Comprando', 'En Tránsito', 'Ejecutando', 'Entregado', 'Facturado', 'Reportes', 'Pagado', 'Perdido'];
        }
        return ['En Solicitud', 'Cotizando', 'Enviada', 'Seguimiento', 'Vendido s/PO', 'Vendido c/PO', 'En Tránsito', 'Facturado', 'Programado', 'Entregado', 'Esperando Pago', 'Sin Respuesta', 'Ganado', 'Perdido'];
    }

    /* Ramas del pipeline: no siguen el orden lineal, así que el botón de
       avanzar nunca las propone — se llega a ellas desde "Ver etapas". */
    var ETAPAS_RAMA = ['vendido s/po', 'vendido c/po', 'perdido', 'ganado', 'sin respuesta'];
    function esRama(nombre) {
        return ETAPAS_RAMA.indexOf(String(nombre || '').toLowerCase()) !== -1;
    }

    function alive(inst) {
        return inst && inst.alive && document.body.contains(inst.root);
    }

    function liveInstances() {
        instances = instances.filter(alive);
        return instances;
    }

    function isVisible(inst) {
        var cs = window.getComputedStyle(inst.root);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
    }

    function isWindowed(inst) { return inst.root.classList.contains('ww-windowed'); }
    function isMinimized(inst) { return inst.root.classList.contains('ww-minimized'); }

    /* ── Sub-widgets como VENTANA cuando la opp está en ventana ─────
       Drive, Conversación, Actividad y Todas-las-tareas son overlays
       SINGLETON del legacy: abiertos desde una opp windowizada tapaban
       TODO el escritorio (modal fullscreen sobre las demás ventanas).
       Regla: si la opp que los abre está en ventana, el sub-widget
       también — en cascada junto a ella. Al cerrarse, widget_window lo
       regresa a modal (el estado ventana no persiste), así el flujo
       modal clásico queda intacto cuando la opp es modal. Se llama
       DESPUÉS del opener legacy (que ya lo dejó visible). */
    function openSubWindowed(inst, overlayId) {
        if (!inst || !isWindowed(inst)) return;          // modo modal clásico
        var ww = window.crmWidgetWindow;
        if (!ww || typeof ww.windowize !== 'function') return;
        var ov = document.getElementById(overlayId);
        if (!ov || !ov.classList.contains('widget-overlay')) return;
        if (ov.classList.contains('ww-windowed')) {
            // Ya está en ventana (p.ej. el drive de OTRA opp): el opener
            // legacy ya re-apuntó su contenido al nuevo foco — solo
            // traerla al frente.
            if (window.crmWidgetStack) {
                window.crmWidgetStack.remove(ov);
                window.crmWidgetStack.push(ov);
            }
            return;
        }
        try { ww.enhance(ov); } catch (e) { }
        var r = null;
        try {
            var card = inst.root.querySelector('.ww-card') || inst.root.firstElementChild;
            var b = card ? card.getBoundingClientRect() : null;
            var vw = window.innerWidth, vh = window.innerHeight;
            // Formularios compactos: ventana a la medida del contenido —
            // con el tamaño genérico quedaban como sábana blanca vacía.
            var pref = {
                widgetOppCrearActividad: { w: 620, h: 560 },
                widgetOppVerActividad: { w: 640, h: 600 },
                widgetTodasTareas: { w: 780, h: 680 },
                // La conversación expandida trae búsqueda y filtros: apaisada.
                widgetOppConversacion: { w: 1100, h: Math.round(vh * 0.84) },
            }[overlayId] || null;
            var w = Math.min(pref ? pref.w : Math.min(Math.round(vw * 0.46), 880), vw - 24);
            var h = Math.min(pref ? pref.h : Math.min(Math.round(vh * 0.74), 740), vh - 24);
            var x = b ? Math.round(Math.min(b.left + 56, vw - w - 12)) : Math.round((vw - w) / 2);
            var y = b ? Math.round(Math.min(b.top + 56, vh - h - 12)) : Math.round((vh - h) / 2);
            r = { x: Math.max(8, x), y: Math.max(8, y), w: w, h: h };
        } catch (e) { r = null; }
        ww.windowize(ov, r);
    }

    function bringFront(inst) {
        if (window.crmWidgetStack) {
            window.crmWidgetStack.remove(inst.root);
            window.crmWidgetStack.push(inst.root);
        }
    }

    function updateBodyScroll() {
        var anyModal = liveInstances().some(function (i) {
            return isVisible(i) && !isWindowed(i);
        });
        document.body.style.overflow = anyModal ? 'hidden' : '';
    }

    /* ── Foco (contrato _woCurrentOppId para los satélites) ───────── */

    function setFocus(inst) {
        focused = inst;
        window._woCurrentOppId = inst.oppId;
        window._woCurrentOppData = inst.data;
        // woSetCurrentOppId (template legacy) además recarga tareas/actividad
        // en el markup legacy oculto — solo avisar cuando el id CAMBIA para
        // no duplicar fetches en cada click.
        if (inst.oppId && inst.oppId !== lastNotifiedOppId &&
            typeof window.woSetCurrentOppId === 'function') {
            lastNotifiedOppId = inst.oppId;
            try { window.woSetCurrentOppId(inst.oppId); } catch (e) { }
        }
    }

    /* ── Creación de instancias ───────────────────────────────────── */

    function createInstance() {
        var tpl = document.getElementById('tplOppWidgetV2');
        if (!tpl) return null;
        var frag = tpl.content.cloneNode(true);
        var root = frag.querySelector('[data-wo="root"]');
        root.setAttribute('data-opp-v2-inst', String(++instSeq));

        var inst = {
            seq: instSeq,
            root: root,
            oppId: null,
            data: null,        // snapshot original (woOriginalData)
            edited: {},        // campos modificados (woEditedFields)
            alive: true,
        };

        // Foco al interactuar con la instancia
        root.addEventListener('pointerdown', function () { setFocus(inst); });

        // Delegación de acciones declarativas (data-action)
        root.addEventListener('click', function (ev) {
            var el = ev.target.closest('[data-action]');
            if (!el || !root.contains(el)) return;
            handleAction(inst, el.getAttribute('data-action'), ev);
        });

        // Backdrop (solo modo modal: en ventana el overlay no recibe clicks)
        root.addEventListener('click', function (ev) {
            if (ev.target === root) close(inst, false);
        });

        // PO / Factura: blur guarda, Enter = blur, focus subraya
        wireDocInput(inst, 'poNumber', 'po_number');
        wireDocInput(inst, 'facturaNumero', 'factura_numero');

        // Conversación embebida: chips de filtro + búsqueda con debounce
        inst.convFiltro = 'todo';
        inst.convQuery = '';
        root.addEventListener('click', function (ev) {
            var chip = ev.target.closest('[data-conv-filtro]');
            if (!chip || !root.contains(chip)) return;
            inst.convFiltro = chip.getAttribute('data-conv-filtro');
            root.querySelectorAll('[data-conv-filtro]').forEach(function (c) {
                c.classList.toggle('is-active', c === chip);
            });
            renderConvFeed(inst);
        });
        // Drive: soltar archivos encima del bloque los sube, sin abrir el
        // gestor ni pasar por el botón.
        var driveBlock = root.querySelector('.wo4-drive');
        if (driveBlock) {
            var dragDepth = 0;
            var traeArchivos = function (ev) {
                return ev.dataTransfer &&
                    Array.prototype.indexOf.call(ev.dataTransfer.types, 'Files') !== -1;
            };
            driveBlock.addEventListener('dragenter', function (ev) {
                if (!traeArchivos(ev)) return;
                ev.preventDefault();
                dragDepth++;
                driveBlock.classList.add('is-drop');
            });
            driveBlock.addEventListener('dragover', function (ev) {
                if (traeArchivos(ev)) ev.preventDefault();
            });
            driveBlock.addEventListener('dragleave', function () {
                dragDepth--;
                if (dragDepth <= 0) { dragDepth = 0; driveBlock.classList.remove('is-drop'); }
            });
            driveBlock.addEventListener('drop', function (ev) {
                if (!traeArchivos(ev)) return;
                ev.preventDefault();
                dragDepth = 0;
                driveBlock.classList.remove('is-drop');
                setFocus(inst);
                subirADrive(inst, ev.dataTransfer.files);
            });
        }

        var driveFileEl = q(inst, 'driveFile');
        if (driveFileEl) {
            driveFileEl.addEventListener('change', function () {
                subirADrive(inst, this.files);
                this.value = '';
            });
        }
        var convFileEl = q(inst, 'convFile');
        if (convFileEl) {
            convFileEl.addEventListener('change', function () {
                encolarAdjuntos(inst, this.files);
                this.value = '';   // permite re-elegir el mismo archivo
            });
        }
        // Pegar una captura (Cmd/Ctrl+V) en la conversacion. Existia en el
        // widget anterior y se quedo fuera del rediseño; el compositor nuevo
        // es un <input type=text>, que no recibe imagenes por si solo.
        var convInputEl = q(inst, 'convInput');
        if (convInputEl) {
            convInputEl.addEventListener('paste', function (ev) {
                var cb = ev.clipboardData || window.clipboardData;
                if (!cb || !cb.items) return;
                var imgs = [];
                for (var i = 0; i < cb.items.length; i++) {
                    var it = cb.items[i];
                    if (it.kind !== 'file') continue;
                    var f = it.getAsFile();
                    // Las capturas llegan sin nombre: se les pone uno para que
                    // el archivo no quede como "image.png" repetido.
                    if (f && /^image\//.test(f.type)) {
                        var ext = (f.type.split('/')[1] || 'png').split('+')[0];
                        imgs.push(new File([f], 'captura-' + Date.now() + '.' + ext, { type: f.type }));
                    } else if (f) {
                        imgs.push(f);
                    }
                }
                if (!imgs.length) return;   // texto normal: que pegue como siempre
                ev.preventDefault();
                encolarAdjuntos(inst, imgs);
            });
        }
        var convSearchEl = q(inst, 'convSearch');
        if (convSearchEl) {
            convSearchEl.addEventListener('input', function () {
                clearTimeout(inst._convSearchTO);
                var v = this.value;
                inst._convSearchTO = setTimeout(function () {
                    inst.convQuery = v.trim().toLowerCase();
                    renderConvFeed(inst);
                }, 200);
            });
        }

        // Probabilidad: drag en la barra
        q(inst, 'probBar').addEventListener('mousedown', function (e) {
            if (inst.soloConsulta || window.ES_INGENIERO) return;
            probDrag = inst;
            updateProbVisual(inst, probFromEvent(inst, e));
            e.preventDefault();
        });

        document.body.appendChild(frag);
        instances.push(inst);

        // Integración con el sistema de ventanas (esquinas, — □, dock).
        if (window.crmWidgetWindow) {
            try { window.crmWidgetWindow.enhance(root); } catch (e) { }
        }
        return inst;
    }

    function wireDocInput(inst, name, field) {
        var input = q(inst, name);
        // El subrayado (reposo / hover / foco) lo lleva el CSS de .wo-doc-input:
        // pintarlo inline aquí ganaba a la hoja de estilos y lo dejaba invisible.
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') input.blur();
        });
        input.addEventListener('blur', function () {
            var val = input.value.trim();
            if (inst.soloConsulta) { input.value = inst.data ? (inst.data[field] || '') : ''; return; }
            if (!inst.data || val === (inst.data[field] || '')) return;
            var fd = new FormData();
            fd.append(field, val);
            fetch('/app/api/oportunidad/' + inst.oppId + '/po/', {
                method: 'POST', body: fd,
                headers: { 'X-CSRFToken': csrf() },
            }).then(function (r) { return r.json(); }).then(function (data) {
                if (data.ok) { inst.data[field] = val; }
                else { input.value = inst.data[field] || ''; }
            }).catch(function () { input.value = inst.data[field] || ''; });
        });
    }

    /* ── Acciones (data-action) ───────────────────────────────────── */

    /* En modo consulta estos botones ni se pintan, pero la delegación es global:
       basta un data-action que sobreviva a un render a medias para dispararlos.
       El servidor ya responde 403; esto evita además abrir ventanas que van a
       morir en un error. Vincular un proyecto y cambiar de pipeline también
       escriben, así que entran a la lista. */
    var ACCIONES_DE_ESCRITURA = [
        'nueva-cot', 'nueva-tarea', 'nueva-actividad', 'vincular-proyecto', 'drive-subir',
    ];

    function handleAction(inst, action, ev) {
        if (inst.soloConsulta && ACCIONES_DE_ESCRITURA.indexOf(action) !== -1) {
            notify('No tienes permiso para esta acción', 'error');
            return;
        }
        switch (action) {
            case 'close':
                ev.stopPropagation();
                close(inst, false);
                break;
            case 'pipeline-izq':
                q(inst, 'pipelineScroll').scrollBy({ left: -150, behavior: 'smooth' });
                break;
            case 'pipeline-der':
                q(inst, 'pipelineScroll').scrollBy({ left: 150, behavior: 'smooth' });
                break;
            case 'nueva-tarea':
                setFocus(inst);
                if (typeof window.crmTaskAbrirCrear === 'function') window.crmTaskAbrirCrear(inst.oppId);
                else notify('Funcionalidad de crear tarea no disponible', 'warning');
                break;
            case 'nueva-cot':
                setFocus(inst);
                openCotizadorV2(inst.oppId, inst);
                break;
            case 'nueva-actividad':
                ev.stopPropagation();
                setFocus(inst);
                if (typeof window.woAbrirWidgetCrearActividad === 'function') {
                    window.woAbrirWidgetCrearActividad();
                    openSubWindowed(inst, 'widgetOppCrearActividad');
                }
                break;
            case 'abrir-drive':
                setFocus(inst);
                if (isWindowed(inst)) {
                    // Multi-drive real: una ventana-iframe POR oportunidad
                    // (página standalone /app/widget/drive/<id>/ — el
                    // singleton legacy se instancia gratis dentro del
                    // iframe, mismo truco que el cotizador).
                    openDriveWindow(inst);
                } else if (typeof window.woAbrirGestorDrive === 'function') {
                    window.woAbrirGestorDrive();
                }
                break;
            case 'abrir-conversacion':
                setFocus(inst);
                if (typeof window.woAbrirGestorConversacion === 'function') {
                    window.woAbrirGestorConversacion();
                    openSubWindowed(inst, 'widgetOppConversacion');
                }
                break;
            case 'vincular-proyecto':
                abrirVincularProyecto(inst);
                break;
            case 'conv-enviar':
                enviarNotaConv(inst);
                break;
            case 'conv-cancelar-respuesta':
                cancelarRespuesta(inst);
                break;
            case 'ver-vistas':
                abrirPanelVistas(inst);
                break;
            case 'imprimir-pdf':
                // Pestaña nueva: WeasyPrint devuelve el PDF inline y el
                // navegador ya trae su propio visor con botón de imprimir.
                window.open('/app/oportunidad/' + inst.oppId + '/pdf/', '_blank');
                break;
            case 'abrir-cliente':
                var cli = inst.data && inst.data.cliente;
                if (!cli || !cli.id) {
                    notify('Esta oportunidad no tiene cliente vinculado', 'error');
                    break;
                }
                /* openClienteModal vive en crm_main.js y pinta sobre el widget
                   #widgetClienteOportunidades, que no está en todas las páginas
                   donde vive la oportunidad (reportes, por ejemplo). Si no se
                   puede abrir ahí, se manda a la ficha del cliente. */
                if (typeof window.openClienteModal === 'function'
                    && document.getElementById('widgetClienteOportunidades')) {
                    setFocus(inst);
                    try {
                        window.openClienteModal(cli.id, cli.nombre || '', 'info');
                    } catch (e) {
                        console.error('[oppV2] openClienteModal:', e);
                        notify('No se pudo abrir la ficha del cliente', 'error');
                    }
                } else {
                    // No hay página de clientes suelta: viven como pestaña del
                    // CRM, así que ahí se manda en vez de inventar una ruta.
                    notify('Abre la ficha desde la pestaña Clientes del CRM', 'error');
                }
                break;
            case 'toggle-info':
                var card = q(inst, 'infoCard');
                var abierto = card.classList.toggle('is-open');
                var txt = q(inst, 'infoToggleTxt');
                if (txt) txt.textContent = abierto ? 'Ver menos' : 'Ver más';
                break;
            case 'abrir-cotizaciones':
                setFocus(inst);
                abrirTodasCotizaciones(inst);
                break;
            case 'drive-subir':
                setFocus(inst);
                var driveEl = q(inst, 'driveFile');
                if (driveEl) driveEl.click();
                break;
            case 'conv-adjuntar':
                setFocus(inst);
                var fileEl = q(inst, 'convFile');
                if (fileEl) fileEl.click();
                break;
            case 'conv-correo':
                setFocus(inst);
                if (typeof window.woConvAbrirCorreoComposer === 'function') {
                    window.woConvAbrirCorreoComposer();
                } else {
                    notify('El composer de correo no está disponible', 'warning');
                }
                break;
            case 'save-confirm':
                saveEdits(inst);
                break;
            case 'save-cancel':
                inst.edited = {};
                hideSaveBar(inst);
                if (inst.data) render(inst, inst.data);
                break;
        }
    }

    /* ── Apertura / política de instancias ────────────────────────── */

    function open(oppId, opts) {
        opts = opts || {};
        var id = parseInt(String(oppId).replace(/[^\d]/g, ''), 10);
        if (!id || isNaN(id)) return;

        var list = liveInstances();

        // ¿Ya está abierta esta oportunidad? → traerla al frente y refrescar.
        var same = list.find(function (i) { return i.oppId === id; });
        if (same) {
            same.root.classList.remove('ww-minimized');  // restaura del dock si aplica
            same.root.style.display = 'flex';
            // Si nos piden ventana (p.ej. desde una notificación) y está como
            // modal, acomodarla como ventana con el rect dado (cabe a la izq).
            if (opts.asWindow && opts.rect && !isWindowed(same) && window.crmWidgetWindow) {
                try { window.crmWidgetWindow.windowize(same.root, opts.rect); } catch (e) { }
            }
            bringFront(same);
            load(same, id);
            return;
        }

        // Política: una instancia MODAL visible se reutiliza (paridad con el
        // legacy: abrir otra opp desde el kanban reemplaza el modal). Las
        // instancias en MODO VENTANA no se tocan: la nueva abre aparte.
        var target = list.find(function (i) {
            return isVisible(i) && !isWindowed(i) && !isMinimized(i);
        });

        if (!target) {
            if (list.length >= MAX_INSTANCES) {
                notify('Máximo ' + MAX_INSTANCES + ' oportunidades abiertas — se reutiliza la activa', 'warning');
                target = (focused && alive(focused)) ? focused : list[list.length - 1];
                target.root.classList.remove('ww-minimized');
            } else {
                target = createInstance();
                if (!target) return;
                var others = liveInstances().filter(function (i) {
                    return i !== target && isVisible(i) && !isMinimized(i);
                });
                target.root.style.display = 'flex';
                // Si ya hay ventanas abiertas, la nueva nace como ventana en
                // cascada (no como modal que taparía a las demás). Con
                // opts.asWindow (p.ej. abierta desde el buscador) SIEMPRE
                // nace como ventana flotante, para que aparezca sobre la
                // sección actual (tareas, ideas, etc.) sin taparla entera.
                if ((others.length || opts.asWindow) && window.crmWidgetWindow) {
                    var vw = window.innerWidth, vh = window.innerHeight;
                    var w = Math.min(Math.round(vw * 0.62), 1150);
                    var h = Math.round(vh * 0.8);
                    var n = others.length;
                    // opts.rect (p.ej. abierta desde una notificación con el
                    // cajón abierto) fija una posición/tamaño explícitos para
                    // que la ventana quepa A LA IZQUIERDA del cajón, sin taparlo.
                    window.crmWidgetWindow.windowize(target.root, opts.rect || {
                        x: Math.max(10, Math.min(40 + n * 38, vw - w - 16)),
                        y: Math.max(8, Math.min(28 + n * 34, vh - h - 12)),
                        w: w, h: h,
                    });
                }
            }
        }

        // asWindow + rect explícito sobre una instancia REUSADA como modal
        // (no recién creada) → convertirla a ventana acomodada a la izquierda.
        if (opts.asWindow && opts.rect && target && !isWindowed(target) && !isMinimized(target) && window.crmWidgetWindow) {
            try { window.crmWidgetWindow.windowize(target.root, opts.rect); } catch (e) { }
        }

        load(target, id);
    }

    function load(inst, oppId) {
        inst.oppId = oppId;
        inst.edited = {};
        inst._lastLoad = Date.now();
        inst.root.style.display = 'flex';
        setFocus(inst);
        updateBodyScroll();

        q(inst, 'loading').style.display = 'block';
        q(inst, 'content').style.display = 'none';
        hideSaveBar(inst);

        // Persistencia + URL: la última abierta es la que se restaura.
        try { sessionStorage.setItem('_crm_open_opp_id', oppId); } catch (e) { }
        if (window.crmWidgetUrl) window.crmWidgetUrl.set('opp', oppId);

        fetch('/app/api/oportunidad-detalle-crm/' + oppId + '/')
            .then(function (r) {
                // 403 = a este usuario le negaron ESTA oportunidad. Se marca
                // aparte para no enseñarlo como un error del sistema.
                return r.json().then(function (j) { j._sinAcceso = (r.status === 403); return j; });
            })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;  // cerrada o reusada mientras cargaba
                if (data._sinAcceso) {
                    q(inst, 'loading').innerHTML =
                        '<svg width="30" height="30" fill="none" stroke="#94A3B8" stroke-width="1.7" viewBox="0 0 24 24" style="margin:0 auto 12px;display:block;"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>' +
                        '<div style="color:#0F172A;font-size:0.95rem;font-weight:700;margin-bottom:6px;">No tienes acceso a esta oportunidad</div>' +
                        '<div style="color:#86868B;font-size:0.82rem;max-width:340px;margin:0 auto 16px;">Un supervisor restringió el acceso. Si crees que es un error, pídele que te lo devuelva.</div>' +
                        '<button type="button" data-action="close" style="background:#F2F2F7;border:none;border-radius:10px;padding:0.55rem 1.4rem;font-weight:600;cursor:pointer;">Cerrar</button>';
                    return;
                }
                if (data.error) {
                    notify('Error: ' + data.error, 'error');
                    doClose(inst);
                    return;
                }
                try {
                    render(inst, data);
                } catch (err) {
                    // Nunca dejar el spinner infinito: el error se muestra en
                    // la card (diagnosticable) y la instancia se puede cerrar.
                    console.error('[oppV2] render error opp ' + oppId + ':', err);
                    q(inst, 'loading').innerHTML =
                        '<div style="color:#FF3B30;font-size:0.9rem;font-weight:600;margin-bottom:0.5rem;">Error al mostrar la oportunidad</div>' +
                        '<div style="color:#86868B;font-size:0.78rem;font-family:monospace;max-width:480px;margin:0 auto 1rem;word-break:break-word;">' + esc(err && err.message) + '</div>' +
                        '<button type="button" data-action="close" style="background:#F2F2F7;border:none;border-radius:10px;padding:0.55rem 1.4rem;font-weight:600;cursor:pointer;">Cerrar</button>';
                    return;
                }
                q(inst, 'loading').style.display = 'none';
                q(inst, 'content').style.display = 'flex';
                setFocus(inst);  // ahora con data completa
                // Proyectos Bitrix24: abrir el Drive automáticamente.
                if (data.tipo_negociacion === 'bitrix_proyecto') {
                    setTimeout(function () {
                        if (isWindowed(inst)) {
                            openDriveWindow(inst);
                        } else if (typeof window.woAbrirGestorDrive === 'function') {
                            window.woAbrirGestorDrive();
                        }
                    }, 150);
                }
            })
            .catch(function () {
                notify('Error cargando detalle', 'error');
                doClose(inst);
            });
    }

    /* ── Render principal (port de renderDetalle, scoped) ─────────── */

    function render(inst, d) {
        inst.data = JSON.parse(JSON.stringify(d));
        inst.edited = {};
        hideSaveBar(inst);
        loadConversacion(inst);

        var tipo = d.tipo_negociacion || 'runrate';
        /* Modo consulta: lo decide el servidor (d.solo_consulta) y por eso vale en
           TODA página. La global window.ES_INGENIERO solo existía en crm_home y en
           la app de levantamientos, así que desde reportes el widget se abría
           editable. Se conserva como respaldo, no como fuente. */
        var ing = !!d.solo_consulta || !!window.ES_INGENIERO;
        inst.soloConsulta = ing;
        // Compat: crm_ingeniero.js seteaba este flag observando el widget legacy.
        if (ing) window._ingenieroModeActive = true;

        // Los metadatos comerciales (monto, cierre, PO, factura, probabilidad,
        // producto y área) no son asunto del ingeniero: fuera la tarjeta entera.
        var infoCard = q(inst, 'infoCard');
        if (infoCard) infoCard.style.display = ing ? 'none' : '';

        // Y fuera los botones que crean cosas. Se recorre por data-action para
        // no depender de que cada uno tenga su propio hook data-wo.
        ACCIONES_DE_ESCRITURA.forEach(function (acc) {
            inst.root.querySelectorAll('[data-action="' + acc + '"]').forEach(function (b) {
                b.style.display = ing ? 'none' : '';
            });
        });

        // ── Tipo de venta: chip discreto de texto ──
        var badge = q(inst, 'typeBadge');
        var etiquetaTipo = tipo === 'bitrix_proyecto' ? 'Proyecto Bitrix24'
                         : tipo === 'proyecto' ? 'Venta proyecto' : 'Venta runrate';
        badge.textContent = etiquetaTipo;
        badge.classList.toggle('is-fijo', tipo === 'bitrix_proyecto' || ing);
        badge.title = (tipo === 'bitrix_proyecto' || ing) ? '' : 'Clic para cambiar de pipeline';
        badge.onclick = (tipo === 'bitrix_proyecto' || ing) ? null : function (e) {
            e.preventDefault();
            e.stopPropagation();
            confirmarCambioTipo(inst, tipo);
        };

        // ── Título (editable) ──
        var titleEl = q(inst, 'title');
        titleEl.textContent = d.oportunidad || '';
        if (ing) {
            titleEl.style.cursor = 'default'; titleEl.title = ''; titleEl.onclick = null;
        } else {
            titleEl.style.cursor = 'pointer';
            titleEl.title = 'Clic para editar nombre';
            titleEl.onclick = function () {
                if (titleEl.querySelector('input')) return;
                var currentName = titleEl.textContent;
                var inp = document.createElement('input');
                inp.type = 'text';
                inp.value = currentName;
                inp.style.cssText = 'font-size:1.8rem;font-weight:700;color:#1D1D1F;border:none;border-bottom:2px solid #0052D4;background:transparent;outline:none;width:100%;letter-spacing:-0.02em;font-family:inherit;padding:0;';
                titleEl.textContent = '';
                titleEl.appendChild(inp);
                inp.focus();
                inp.select();
                function commitTitle() {
                    var newName = inp.value.trim();
                    if (!newName) newName = currentName;
                    titleEl.textContent = newName;
                    if (newName !== (inst.data.oportunidad || '')) {
                        fieldChanged(inst, 'oportunidad', newName);
                    }
                }
                inp.addEventListener('blur', commitTitle);
                inp.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
                    if (e.key === 'Escape') { titleEl.textContent = currentName; }
                });
            };
        }

        // Título de ventana (dock, breadcrumb)
        inst.root.setAttribute('data-widget-title', d.oportunidad || 'Oportunidad');

        // ── Etapa: barra segmentada + "Avanzar a <siguiente>" ──
        // La tira de 12+ pastillas con scroll se sustituye por el progreso y la
        // acción real. Saltar a una etapa arbitraria (y las ramas) vive en el
        // panel de "Ver etapas".
        var etapas = getEtapasForTipo(tipo);
        var currentEtapa = d.etapa_corta || etapas[0];
        var currentIdx = -1;
        for (var i = 0; i < etapas.length; i++) {
            if (etapas[i].toLowerCase() === currentEtapa.toLowerCase() ||
                currentEtapa.toLowerCase().indexOf(etapas[i].toLowerCase()) !== -1 ||
                etapas[i].toLowerCase().indexOf(currentEtapa.toLowerCase()) !== -1) {
                currentIdx = i;
                break;
            }
        }
        if (currentIdx === -1) currentIdx = 0;

        var pipelineWrap = q(inst, 'pipelineWrap');
        var sinPipeline = (tipo === 'bitrix_proyecto');
        pipelineWrap.style.display = sinPipeline ? 'none' : '';

        var stagesContainer = q(inst, 'pipelineStages');
        stagesContainer.innerHTML = '';

        etapas.forEach(function (et, idx) {
            if (idx > 0) {
                var conn = document.createElement('span');
                conn.className = 'wo-stage-connector' + (idx <= currentIdx ? ' completed' : '');
                stagesContainer.appendChild(conn);
            }
            var btn = document.createElement('button');
            btn.type = 'button';
            if (idx < currentIdx) {
                btn.className = 'wo-stage-btn completed';
                btn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> ' + esc(et);
            } else if (idx === currentIdx) {
                btn.className = 'wo-stage-btn active';
                btn.textContent = et;
            } else {
                btn.className = 'wo-stage-btn';
                btn.textContent = et;
            }
            if (ing) {
                btn.style.pointerEvents = 'none';
                btn.style.opacity = '0.7';
            } else {
                btn.addEventListener('click', function () { changeStage(inst, et); });
            }
            stagesContainer.appendChild(btn);
        });

        setTimeout(function () {
            var activeBtn = stagesContainer.querySelector('.wo-stage-btn.active');
            if (activeBtn) {
                var scroll = q(inst, 'pipelineScroll');
                scroll.scrollLeft = activeBtn.offsetLeft - scroll.offsetWidth / 2 + activeBtn.offsetWidth / 2;
            }
        }, 50);

        pintarAvisoTienda(inst, d);

        // ── Info card ──
        pintarMonto(inst, d);
        var mesNombre = MES_NOMBRES[d.mes_cierre] || d.mes_cierre || '-';
        q(inst, 'fechaCierre').textContent = mesNombre + ' ' + new Date().getFullYear();
        q(inst, 'producto').textContent = d.producto || 'N/A';
        q(inst, 'area').textContent = d.area || 'N/A';
        q(inst, 'poNumber').value = d.po_number || '';
        q(inst, 'facturaNumero').value = d.factura_numero || '';
        updateProbVisual(inst, d.probabilidad_cierre || 0);

        // ── Vendedor / Cliente / Contacto ──
        var vendedor = d.usuario || 'Sin asignar';
        q(inst, 'vendedorAvatar').textContent = getInitials(vendedor);
        q(inst, 'vendedorName').textContent = vendedor;
        var clienteNombre = d.cliente ? d.cliente.nombre : 'Sin empresa';
        q(inst, 'clienteName').textContent = clienteNombre;
        var avEmp = q(inst, 'clienteAvatarEmp');
        if (avEmp) avEmp.textContent = getInitials(clienteNombre);
        // El avatar morado acompaña al CONTACTO; si no hay, cae al cliente
        // para no dejar un círculo en blanco.
        // El contacto cuelga del cliente, sin avatar propio: comparten el
        // circulo verde de la empresa.
        q(inst, 'contactoName').textContent = d.contacto || 'Sin contacto';

        // ── Ojo: quién ha visto la oportunidad ──
        cargarVistas(inst);

        // ── Cotizaciones ──
        renderCotizaciones(inst, d);

        // ── Edición inline ──
        if (!ing) setupEditable(inst, d);
        else aplicarRestriccionesIngeniero(inst);

        // ── Secciones asíncronas (un error en una sección no tumba el render) ──
        try { renderTareas(inst); } catch (e) { console.error('[oppV2] tareas:', e); }
        try { renderActividad(inst); } catch (e) { console.error('[oppV2] actividad:', e); }
        try { renderProyecto(inst, d); } catch (e) { console.error('[oppV2] proyecto:', e); }
        try { renderDrive(inst); } catch (e) { console.error('[oppV2] drive:', e); }
    }

    function renderCotizaciones(inst, d) {
        var ing = !!inst.soloConsulta;
        var quoteList = q(inst, 'quoteList');
        quoteList.innerHTML = '';
        q(inst, 'btnNuevaCot').style.display = ing ? 'none' : '';
        if (d.cotizaciones && d.cotizaciones.length > 0) {
            pintarCotizaciones(inst, quoteList, d.cotizaciones);
        } else {
            quoteList.innerHTML = '<div class="wo4-vacio">Sin cotizaciones aún</div>';
        }
    }

    /* Pinta las tarjetas de cotización en cualquier contenedor: la lista del
       lateral y la ventana de "ver todas" comparten el mismo render. */
    function pintarCotizaciones(inst, contenedor, cots) {
        var soloConsulta = !!inst.soloConsulta;
        cots.forEach(function (cot) {
            var card = document.createElement('div');
            card.className = 'wo4-cot';
            var cotId = String(cot.id == null ? '' : cot.id).padStart(3, '0');
            var totalStr = (Number(cot.total) || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 });
            card.innerHTML =
                '<div class="wo4-cot-b" data-cot-open>' +
                '<div class="wo4-cot-t">COT-' + new Date().getFullYear() + '-' + cotId + ' <span class="wo4-v10">v1.0</span></div>' +
                '<div class="wo4-cot-m">' + esc(cot.fecha) + ' &middot; $' + totalStr + '</div>' +
                '</div>' +
                '<div class="wo4-cot-a">' +
                (soloConsulta ? '' :
                '<button type="button" class="wo4-cot-btn" data-cot-edit title="Editar">' +
                '<svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 013 3L12 15l-4 1 1-4z"/></svg></button>') +
                '<a class="wo4-cot-btn" href="/app/cotizacion/pdf/' + cot.id + '/" title="Descargar">' +
                '<svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></a>' +
                '</div>';
            card.querySelector('[data-cot-open]').addEventListener('click', function () {
                window.open('/app/cotizacion/view/' + cot.id + '/', '_blank');
            });
            var btnEdit = card.querySelector('[data-cot-edit]');
            if (btnEdit) btnEdit.addEventListener('click', function (e) {
                e.preventDefault();
                setFocus(inst);
                openEditCotizacionV2(cot.id, inst);
            });
            contenedor.appendChild(card);
        });
    }

    /* ── Quién ha visto la oportunidad ──────────────────────────────
       El ojo del encabezado muestra los tres últimos que la abrieron; al
       hacer clic sale el panel con todos, qué fue lo último que hizo cada
       uno, y —para administradores, superusuarios y supervisores— el botón
       para negarle el acceso a esta oportunidad en concreto. */

    function _avatarHtml(p, cls) {
        return '<span class="' + cls + '" title="' + esc(p.nombre) + '">' +
            (p.avatar
                ? '<img src="' + esc(p.avatar) + '" alt="">'
                : esc(p.iniciales || '?')) +
            '</span>';
    }

    function cargarVistas(inst) {
        var btn = q(inst, 'ojoBtn');
        if (!btn) return;
        fetch('/app/api/oportunidad/' + inst.oppId + '/vistas/', { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                if (!data || !data.success || !alive(inst)) return;
                inst.vistas = data;
                var avs = q(inst, 'ojoAvatares');
                var tot = q(inst, 'ojoTotal');
                var vistos = (data.vistas || []).filter(function (v) { return v.ultima_vez; });
                var n = vistos.length;
                /* Con una sola persona los avatares apilados no aportan y el
                   círculo compite con el icono del ojo: ahí va solo el número.
                   A partir de dos sí se leen como grupo. */
                if (avs) {
                    avs.innerHTML = n >= 2
                        ? vistos.slice(0, 3).map(function (v) {
                              return _avatarHtml(v, 'wo4-ojo-av');
                          }).join('')
                        : '';
                }
                if (tot) tot.textContent = (n >= 2 && n > 3) ? ('+' + (n - 3)) : String(n);
                btn.title = n === 1 ? '1 persona ha visto esta oportunidad'
                                    : n + ' personas han visto esta oportunidad';
            })
            .catch(function () { /* el ojo es informativo: si falla, se queda vacío */ });
    }

    // Buscador en cuadro. El autocompletado en linea escribia dentro de la
    // celda de la tarjeta de personas, que mide unos pocos centimetros: el
    // texto se cortaba y los resultados no cabian. Aqui hay sitio de sobra.
    function abrirBuscador(opts) {
        var previo = document.getElementById('wo4BuscarOverlay');
        if (previo) previo.remove();

        var ov = document.createElement('div');
        ov.id = 'wo4BuscarOverlay';
        ov.className = 'wo4-vistas-ov';
        ov.innerHTML =
            '<div class="wo4-vistas-card wo4-buscar-card">' +
            '<div class="wo4-vistas-head">' +
            '<svg width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>' +
            '<h3>' + esc(opts.titulo) + '</h3>' +
            '<button type="button" class="wo4-vistas-x" data-cerrar title="Cerrar">' +
            '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>' +
            '</div>' +
            '<div class="wo4-buscar-inp-wrap">' +
            '<input type="text" class="wo4-buscar-inp" data-inp placeholder="' + esc(opts.placeholder) + '" />' +
            '</div>' +
            '<div class="wo4-vistas-body" data-lista>' +
            '<div class="wo4-vistas-vacio">Escribe para buscar…</div>' +
            '</div>' +
            (opts.pie ? '<div class="wo4-vistas-pie"><button type="button" ' +
                'class="wo4-link" data-pie>' + esc(opts.pie) + '</button></div>' : '') +
            '</div>';
        document.body.appendChild(ov);

        var cerrar = function () {
            ov.remove();
            document.removeEventListener('keydown', escKey);
        };
        ov.addEventListener('click', function (ev) {
            if (ev.target === ov || ev.target.closest('[data-cerrar]')) cerrar();
        });
        var escKey = function (ev) { if (ev.key === 'Escape') cerrar(); };
        document.addEventListener('keydown', escKey);

        var inp = ov.querySelector('[data-inp]');
        var lista = ov.querySelector('[data-lista]');
        var btnPie = ov.querySelector('[data-pie]');
        if (btnPie) btnPie.onclick = function () { cerrar(); opts.alPie(); };
        inp.focus();

        var pintar = function (items) {
            if (!items.length) {
                lista.innerHTML = '<div class="wo4-vistas-vacio">Sin resultados.</div>';
                return;
            }
            lista.innerHTML = '';
            items.forEach(function (item) {
                var fila = document.createElement('button');
                fila.type = 'button';
                fila.className = 'wo4-buscar-item';
                var etq = opts.etiqueta(item);
                fila.innerHTML = '<span class="wo4-buscar-av">' + esc(getInitials(etq.titulo)) + '</span>' +
                    '<span class="wo4-buscar-txt"><span class="wo4-buscar-n">' + esc(etq.titulo) + '</span>' +
                    (etq.sub ? '<span class="wo4-buscar-sub">' + esc(etq.sub) + '</span>' : '') + '</span>';
                fila.onclick = function () { opts.alElegir(item); cerrar(); };
                lista.appendChild(fila);
            });
        };

        var timer = null;
        var buscar = function () {
            var qStr = inp.value.trim();
            var sep = opts.url.indexOf('?') !== -1 ? '&' : '?';
            fetch(opts.url + sep + 'q=' + encodeURIComponent(qStr), { credentials: 'same-origin' })
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    pintar(data.clientes || data.usuarios || data.contactos || []);
                })
                .catch(function () {
                    lista.innerHTML = '<div class="wo4-vistas-vacio">No se pudo buscar.</div>';
                });
        };
        inp.addEventListener('input', function () {
            clearTimeout(timer);
            timer = setTimeout(buscar, 220);
        });
        buscar();   // la lista inicial, sin que el usuario teclee nada
    }

    function abrirPanelVistas(inst) {
        var previo = document.getElementById('wo4VistasOverlay');
        if (previo) previo.remove();

        var ov = document.createElement('div');
        ov.id = 'wo4VistasOverlay';
        ov.className = 'wo4-vistas-ov';
        ov.innerHTML =
            '<div class="wo4-vistas-card">' +
            '<div class="wo4-vistas-head">' +
            '<svg width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>' +
            '<h3>Quién ha visto esta oportunidad</h3>' +
            '<button type="button" class="wo4-vistas-x" data-cerrar title="Cerrar">' +
            '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>' +
            '</div>' +
            '<div class="wo4-vistas-body" data-lista>' +
            '<div class="wo4-vistas-vacio">Cargando…</div>' +
            '</div>' +
            '<div class="wo4-vistas-pie" data-pie></div>' +
            '</div>';
        document.body.appendChild(ov);

        ov.addEventListener('click', function (ev) {
            if (ev.target === ov || ev.target.closest('[data-cerrar]')) ov.remove();
        });
        var escKey = function (ev) {
            if (ev.key === 'Escape') { ov.remove(); document.removeEventListener('keydown', escKey); }
        };
        document.addEventListener('keydown', escKey);

        var pintar = function (data) {
            var lista = ov.querySelector('[data-lista]');
            var pie = ov.querySelector('[data-pie]');
            var vistas = (data && data.vistas) || [];
            if (!vistas.length) {
                lista.innerHTML = '<div class="wo4-vistas-vacio">Todavía nadie más ha abierto esta oportunidad.</div>';
                if (pie) pie.textContent = '';
                return;
            }
            lista.innerHTML = vistas.map(function (v) {
                var meta = v.ultima_vez
                    ? ('Última vez: ' + esc(v.ultima_vez) +
                       (v.veces > 1 ? ' · ' + v.veces + ' veces' : ''))
                    : 'Nunca la ha abierto';
                var acc = v.ultima_accion
                    ? '<div class="wo4-vista-acc">' + esc(v.ultima_accion) +
                      (v.ultima_accion_fecha ? ' · ' + esc(v.ultima_accion_fecha) : '') + '</div>'
                    : '';
                var tags = '';
                if (v.es_dueno) tags += '<span class="wo4-vista-tag">Dueño</span>';
                if (v.bloqueado) tags += '<span class="wo4-vista-tag bloq">Sin acceso</span>';
                // El dueño nunca se puede bloquear; el servidor lo rechaza igual.
                var btn = (data.puede_bloquear && !v.es_dueno)
                    ? '<button type="button" class="wo4-vista-btn' + (v.bloqueado ? ' des' : '') +
                      '" data-toggle-bloqueo="' + v.id + '" data-bloquear="' + (v.bloqueado ? '0' : '1') + '">' +
                      (v.bloqueado ? 'Dar acceso' : 'Quitar acceso') + '</button>'
                    : '';
                return '<div class="wo4-vista' + (v.bloqueado ? ' is-bloqueado' : '') + '">' +
                    _avatarHtml(v, 'wo4-vista-av') +
                    '<div class="wo4-vista-b">' +
                        '<div class="wo4-vista-n">' + esc(v.nombre) + tags + '</div>' +
                        '<div class="wo4-vista-m">' + meta + '</div>' + acc +
                    '</div>' + btn +
                '</div>';
            }).join('');
            if (pie) {
                pie.textContent = data.puede_bloquear
                    ? 'Quitar el acceso impide que esa persona abra esta oportunidad. No aplica al dueño ni a otros supervisores.'
                    : 'Solo supervisores y administradores pueden restringir el acceso.';
            }
        };

        var recargar = function () {
            fetch('/app/api/oportunidad/' + inst.oppId + '/vistas/', { credentials: 'same-origin' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (data) {
                    if (!document.body.contains(ov)) return;
                    inst.vistas = data;
                    pintar(data);
                })
                .catch(function () {
                    var lista = ov.querySelector('[data-lista]');
                    if (lista) lista.innerHTML = '<div class="wo4-vistas-vacio">No se pudo cargar. Inténtalo otra vez.</div>';
                });
        };

        // Si el ojo ya trajo los datos, se pintan de una y se refrescan detrás.
        if (inst.vistas) pintar(inst.vistas);
        recargar();

        ov.addEventListener('click', function (ev) {
            var b = ev.target.closest('[data-toggle-bloqueo]');
            if (!b) return;
            var uid = parseInt(b.getAttribute('data-toggle-bloqueo'), 10);
            var bloquear = b.getAttribute('data-bloquear') === '1';
            b.disabled = true;
            b.textContent = bloquear ? 'Quitando…' : 'Dando…';
            fetch('/app/api/oportunidad/' + inst.oppId + '/bloquear-acceso/', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf() },
                body: JSON.stringify({ usuario_id: uid, bloquear: bloquear }),
            })
                .then(function (r) { return r.json(); })
                .then(function (d) {
                    if (!d || !d.success) {
                        notify((d && d.error) || 'No se pudo cambiar el acceso', 'error');
                    } else {
                        notify(bloquear ? 'Acceso retirado' : 'Acceso restituido', 'success');
                    }
                    recargar();
                    cargarVistas(inst);
                })
                .catch(function () {
                    notify('No se pudo cambiar el acceso', 'error');
                    recargar();
                });
        });
    }

    /* ── Cambio de tipo (modal de confirmación singleton) ─────────── */

    function confirmarCambioTipo(inst, tipoActual) {
        var newTipo = tipoActual === 'proyecto' ? 'runrate' : 'proyecto';
        var targetName = newTipo === 'proyecto' ? 'Ventas de Proyectos' : 'Ventas Runrate';

        var overlay = document.getElementById('widgetConfirmTipo');
        if (!overlay) { notify('Error: widgetConfirmTipo no encontrado', 'error'); return; }
        var txt = document.getElementById('confirmTipoText');
        if (txt) txt.innerHTML = '¿Estás seguro que deseas cambiar esta oportunidad a <b>' + targetName + '</b>?<br><br>Al confirmar, las etapas del pipeline se reiniciarán a su estado inicial.';
        var btnCancel = document.getElementById('confirmTipoCancel');
        var btnAccept = document.getElementById('confirmTipoAccept');

        overlay.classList.add('active');
        btnCancel.onclick = function () { overlay.classList.remove('active'); };
        btnAccept.onclick = function () {
            overlay.classList.remove('active');
            var fd = new FormData();
            fd.append('tipo_negociacion', newTipo);
            fd.append('etapa_corta', getEtapasForTipo(newTipo)[0]);
            btnAccept.textContent = 'Cambiando...';
            fetch('/app/api/editar-oportunidad/' + inst.oppId + '/', {
                method: 'POST',
                headers: { 'X-CSRFToken': csrf() },
                body: fd,
            }).then(function (r) { return r.json(); }).then(function (resp) {
                btnAccept.textContent = 'Sí, cambiar';
                if (resp.success) {
                    notify('Tipo cambiado a ' + (newTipo === 'proyecto' ? 'Proyecto' : 'Runrate'), 'success');
                    emitOppChange(inst.oppId);
                    load(inst, inst.oppId);
                } else {
                    notify(resp.error || 'Error', 'error');
                }
            });
        };
    }

    /* ── Edición inline ───────────────────────────────────────────── */

    function showSaveBar(inst) {
        if (Object.keys(inst.edited).length > 0) q(inst, 'saveBar').style.display = 'flex';
    }
    function hideSaveBar(inst) {
        q(inst, 'saveBar').style.display = 'none';
    }
    function fieldChanged(inst, field, value) {
        inst.edited[field] = value;
        showSaveBar(inst);
    }

    function makeSelect(options, currentVal) {
        var sel = document.createElement('select');
        sel.className = 'wo-inline-select';
        options.forEach(function (o) {
            var opt = document.createElement('option');
            opt.value = o[0];
            opt.textContent = o[1];
            if (o[0] === currentVal || o[1] === currentVal) opt.selected = true;
            sel.appendChild(opt);
        });
        return sel;
    }

    // NOTA: aqui vivia makeAutocomplete, el autocompletado EN LINEA. Se retiro
    // porque su desplegable (position:absolute) lo recortaba la columna lateral,
    // que tiene overflow-y:auto: el campo se abria y la lista no aparecia nunca.
    // Cliente, contacto y responsable usan abrirBuscador, que es un cuadro y no
    // depende de donde este la celda.

    function wireSelectField(inst, name, field, options, suffix) {
        var el = q(inst, name);
        el.classList.add('editable');
        el.onclick = function () {
            if (el.querySelector('select')) return;
            var currentVal = inst.edited[field] || inst.data[field] || '';
            var sel = makeSelect(options, currentVal);
            el.textContent = '';
            el.appendChild(sel);
            sel.focus();
            function setLabel() {
                var label = sel.options[sel.selectedIndex].text;
                el.textContent = label + (suffix || '');
            }
            sel.addEventListener('change', function () {
                var v = sel.value;
                setLabel();
                if (v !== inst.data[field]) fieldChanged(inst, field, v);
            });
            sel.addEventListener('blur', function () {
                if (!sel.parentNode) return;
                setLabel();
            });
        };
    }

    function setupEditable(inst, d) {
        // Monto: solo lectura.
        var montoEl = q(inst, 'monto');
        montoEl.classList.remove('editable');
        montoEl.onclick = null;
        montoEl.style.cursor = 'default';

        wireSelectField(inst, 'producto', 'producto', WO_PRODUCTOS);
        wireSelectField(inst, 'area', 'area', WO_AREAS);
        wireSelectField(inst, 'fechaCierre', 'mes_cierre', WO_MESES, ' ' + new Date().getFullYear());

        q(inst, 'probValue').classList.add('editable');

        // Cliente (autocomplete)
        var clienteNameEl = q(inst, 'clienteName');
        var contactoEl = q(inst, 'contactoName');
        clienteNameEl.classList.add('editable');
        clienteNameEl.onclick = function () {
            var actual = inst.data && inst.data.cliente;
            abrirBuscador({
                titulo: 'Cambiar el cliente',
                placeholder: 'Buscar cliente por nombre…',
                url: '/app/api/buscar-clientes/',
                // La ficha del cliente se abria desde el chip de la franja, que
                // ya no existe; vive aqui para no perder esa consulta.
                pie: actual && actual.id ? ('Ver la ficha de ' + actual.nombre) : '',
                alPie: function () { handleAction(inst, 'abrir-cliente'); },
                etiqueta: function (item) {
                    return { titulo: item.nombre, sub: item.contacto_principal || '' };
                },
                alElegir: function (item) {
                    clienteNameEl.textContent = item.nombre;
                    var avEmpEl = q(inst, 'clienteAvatarEmp');
                    if (avEmpEl) avEmpEl.textContent = getInitials(item.nombre);
                    contactoEl.textContent = item.contacto_principal || 'Sin contacto';
                    if (item.id !== (inst.data.cliente ? inst.data.cliente.id : null)) {
                        fieldChanged(inst, 'cliente', item.id);
                    }
                },
            });
        };

        // Contacto: depende del cliente, asi que primero hay que tener uno.
        contactoEl.classList.add('editable');
        contactoEl.onclick = function () {
            var cId = inst.edited.cliente || (inst.data.cliente ? inst.data.cliente.id : '');
            if (!cId) {
                notify('Primero elige el cliente: los contactos son suyos', 'error');
                return;
            }
            abrirBuscador({
                titulo: 'Cambiar el contacto',
                placeholder: 'Buscar contacto…',
                url: '/app/api/buscar-contactos/?cliente_id=' + cId,
                etiqueta: function (item) {
                    var n = item.nombre_completo || (item.nombre + ' ' + (item.apellido || '')).trim();
                    return { titulo: n, sub: item.puesto || item.email || '' };
                },
                alElegir: function (item) {
                    var name = item.nombre_completo || (item.nombre + ' ' + (item.apellido || '')).trim();
                    contactoEl.textContent = name;
                    if (item.id !== inst.data.contacto_id) {
                        fieldChanged(inst, 'contacto', item.id);
                    }
                },
            });
        };

        // Vendedor: mismo cuadro que cliente y contacto.
        //
        // Con el autocompletado en linea no se podia cambiar: su desplegable es
        // position:absolute y la columna lateral tiene overflow-y:auto, asi que
        // lo RECORTABA — el campo se abria, se escribia el nombre y la lista no
        // aparecia nunca. Ademas quedaba del ancho de media celda.
        var vendedorNameEl = q(inst, 'vendedorName');
        var vendedorAvatarEl = q(inst, 'vendedorAvatar');
        vendedorNameEl.classList.add('editable');
        vendedorNameEl.onclick = function () {
            abrirBuscador({
                titulo: 'Cambiar el responsable',
                placeholder: 'Buscar usuario…',
                url: '/app/api/buscar-usuarios/',
                etiqueta: function (item) {
                    return {
                        titulo: item.nombre || item.nombre_completo || item.username || '',
                        sub: item.rol || item.email || '',
                    };
                },
                alElegir: function (item) {
                    var name = item.nombre || item.nombre_completo || item.username;
                    vendedorNameEl.textContent = name;
                    if (vendedorAvatarEl) vendedorAvatarEl.textContent = getInitials(name);
                    if (item.id !== inst.data.usuario_id) {
                        fieldChanged(inst, 'usuario', item.id);
                    }
                },
            });
        };
    }

    function aplicarRestriccionesIngeniero(inst) {
        inst.root.querySelectorAll('.wo-editable, .editable').forEach(function (el) {
            el.style.cursor = 'default';
            el.onclick = null;
        });
        // PO y Factura son inputs de texto: sin readOnly seguirían aceptando
        // teclas aunque el guardado esté cortado.
        inst.root.querySelectorAll('.wo4-doc-inp').forEach(function (el) {
            el.readOnly = true;
            el.tabIndex = -1;
        });
    }

    /* ── Probabilidad (drag) ──────────────────────────────────────── */

    var probDrag = null;  // instancia en drag, o null

    function probFromEvent(inst, e) {
        var rect = q(inst, 'probBar').getBoundingClientRect();
        var x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
        var pct = Math.round((x / rect.width) * 100 / 5) * 5;
        return Math.max(0, Math.min(100, pct));
    }

    function updateProbVisual(inst, val) {
        var color = val >= 70 ? '#16A34A' : val >= 40 ? '#F59E0B' : '#EF4444';
        var probValEl = q(inst, 'probValue');
        var probFillEl = q(inst, 'probFill');
        probValEl.textContent = val + '%';
        probValEl.style.color = color;
        probFillEl.style.width = val + '%';
        probFillEl.style.background = color;
    }

    document.addEventListener('mousemove', function (e) {
        if (!probDrag) return;
        updateProbVisual(probDrag, probFromEvent(probDrag, e));
    });
    document.addEventListener('mouseup', function (e) {
        if (!probDrag) return;
        var inst = probDrag;
        probDrag = null;
        var val = probFromEvent(inst, e);
        updateProbVisual(inst, val);
        if (inst.data && val !== (inst.data.probabilidad_cierre || 0)) {
            fieldChanged(inst, 'probabilidad', val);
        }
    });

    /* ── Guardar / etapa ──────────────────────────────────────────── */

    function emitOppChange(oppId) {
        if (window.crmDataBus) window.crmDataBus.emit('oportunidad', 'update', oppId);
        else if (typeof window.refreshCrmTable === 'function') window.refreshCrmTable();
    }

    function saveEdits(inst) {
        if (Object.keys(inst.edited).length === 0) { hideSaveBar(inst); return; }
        var fd = new FormData();
        for (var key in inst.edited) fd.append(key, inst.edited[key]);
        var btn = q(inst, 'saveConfirm');
        btn.textContent = 'Guardando...';
        btn.disabled = true;
        fetch('/app/api/editar-oportunidad/' + inst.oppId + '/', {
            method: 'POST',
            headers: { 'X-CSRFToken': csrf() },
            body: fd,
        })
            .then(function (r) { return r.json(); })
            .then(function (resp) {
                btn.textContent = 'Guardar';
                btn.disabled = false;
                if (resp.success) {
                    notify('Cambios guardados', 'success');
                    inst.edited = {};
                    hideSaveBar(inst);
                    emitOppChange(inst.oppId);
                    load(inst, inst.oppId);
                    if (resp.tienda) tiendaPreguntarEtapa(inst.oppId, resp.tienda, function (ok) { if (ok && alive(inst)) load(inst, inst.oppId); });
                } else {
                    notify(resp.error || 'Error al guardar', 'error');
                }
            })
            .catch(function () {
                btn.textContent = 'Guardar';
                btn.disabled = false;
                notify('Error de conexión', 'error');
            });
    }

    function changeStage(inst, etapa) {
        var fd = new FormData();
        fd.append('etapa_corta', etapa);
        fetch('/app/api/editar-oportunidad/' + inst.oppId + '/', {
            method: 'POST',
            headers: { 'X-CSRFToken': csrf() },
            body: fd,
        }).then(function (r) { return r.json(); }).then(function (resp) {
            if (resp.success) {
                notify('Etapa actualizada', 'success');
                emitOppChange(inst.oppId);
                load(inst, inst.oppId);
                if (resp.tienda) {
                    var oppId = inst.oppId;
                    tiendaPreguntarEtapa(oppId, resp.tienda, function (ok) {
                        if (ok && alive(inst) && inst.oppId === oppId) load(inst, oppId);
                    });
                }
            } else {
                notify(resp.error || 'Error', 'error');
            }
        });
    }

    /* ── Cierre con validación de actividad ───────────────────────── */

    function close(inst, forceClose) {
        var d = inst.data;
        var esResponsable = d && d.usuario_id && window._CRM_CONFIG &&
            String(d.usuario_id) === String(window._CRM_CONFIG.userId);
        var etapaSinActividad = ['Ganado', 'Perdido', 'Pagado'];
        var etapaActual = d && d.etapa_corta ? d.etapa_corta : '';
        var esEtapaCerrada = etapaSinActividad.indexOf(etapaActual) !== -1;

        if (!forceClose && inst.oppId && esResponsable && !esEtapaCerrada) {
            fetch('/app/api/oportunidad/' + inst.oppId + '/tareas/')
                .then(function (r) { return r.json(); })
                .then(function (res) {
                    if (res.success && res.tareas) {
                        var pendientes = res.tareas.filter(function (t) { return t.estado !== 'completada'; });
                        if (pendientes.length === 0) {
                            showMissingActivityWarning(inst);
                            return;
                        }
                    }
                    doClose(inst);
                })
                .catch(function () { doClose(inst); });
        } else {
            doClose(inst);
        }
    }

    function doClose(inst) {
        inst.root.classList.add('closing');
        var root = inst.root;
        setTimeout(function () {
            if (window.crmWidgetStack) window.crmWidgetStack.remove(root);
            root.remove();
        }, 200);
        inst.alive = false;
        instances = instances.filter(function (i) { return i !== inst; });

        // Persistencia/URL: si esta instancia era la registrada, pasársela a
        // la siguiente visible o limpiar.
        try {
            var stored = parseInt(sessionStorage.getItem('_crm_open_opp_id'), 10);
            if (stored === inst.oppId) {
                var next = liveInstances().filter(function (i) { return isVisible(i) || isMinimized(i); }).pop();
                if (next && next.oppId) {
                    sessionStorage.setItem('_crm_open_opp_id', next.oppId);
                    if (window.crmWidgetUrl) window.crmWidgetUrl.set('opp', next.oppId);
                    setFocus(next);
                } else {
                    sessionStorage.removeItem('_crm_open_opp_id');
                    if (window.crmWidgetUrl) window.crmWidgetUrl.clear('opp');
                }
            }
        } catch (e) { }

        if (focused === inst) focused = liveInstances()[liveInstances().length - 1] || null;
        updateBodyScroll();
        if (typeof window.refreshCrmTable === 'function') window.refreshCrmTable();
    }

    function showMissingActivityWarning(inst) {
        var existing = document.getElementById('warnMissingActivity');
        if (existing) existing.remove();

        var warn = document.createElement('div');
        warn.id = 'warnMissingActivity';
        warn.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:99999;display:flex;align-items:center;justify-content:center;animation:fadeIn 0.2s;';
        warn.innerHTML = '<div style="background:#fff;border-radius:16px;padding:2rem;max-width:380px;width:90%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.25);">' +
            '<div style="width:56px;height:56px;border-radius:50%;background:rgba(255,149,0,0.12);display:flex;align-items:center;justify-content:center;margin:0 auto 1rem;">' +
            '<svg width="28" height="28" fill="none" stroke="#FF9500" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>' +
            '</div>' +
            '<h3 style="margin:0 0 0.5rem;font-size:1.15rem;font-weight:700;color:#1D1D1F;">Falta agendar actividad</h3>' +
            '<p style="margin:0 0 1.5rem;font-size:0.9rem;color:#86868B;line-height:1.5;">Cada oportunidad debe tener al menos una actividad programada para garantizar el seguimiento.</p>' +
            '<div style="display:flex;gap:0.75rem;justify-content:center;">' +
            '<button data-warn-agendar style="background:#0052D4;color:#fff;border:none;padding:0.7rem 1.5rem;border-radius:10px;font-weight:700;font-size:0.9rem;cursor:pointer;display:inline-flex;align-items:center;gap:6px;">' +
            '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>' +
            'Agendar Actividad' +
            '</button>' +
            '</div>' +
            '</div>';
        document.body.appendChild(warn);

        warn.querySelector('[data-warn-agendar]').addEventListener('click', function () {
            warn.remove();
            setFocus(inst);
            if (typeof window.woAbrirWidgetCrearActividad === 'function') {
                window.woAbrirWidgetCrearActividad();
            }
        });
    }

    /* ── Mitades Tareas | Actividades ──────────────────────────────
       Las dos listas se pintan igual (misma fila compacta y mismo orden:
       vencidas primero, completadas al final), pero vienen de endpoints
       distintos: /api/tareas/ son tareas y /api/oportunidad/<id>/tareas/
       son las actividades agendadas (las que van al calendario). */

    var TOPE_LISTA = 8;   // filas visibles antes de "Ver todas"

    function ordenarPendientes(lista, now) {
        lista.sort(function (a, b) {
            var aDone = a.estado === 'completada', bDone = b.estado === 'completada';
            var aV = !aDone && a.fecha_limite && new Date(a.fecha_limite) < now;
            var bV = !bDone && b.fecha_limite && new Date(b.fecha_limite) < now;
            if (aV && !bV) return -1; if (!aV && bV) return 1;
            if (aDone && !bDone) return 1; if (!aDone && bDone) return -1;
            var aT = a.fecha_limite ? new Date(a.fecha_limite).getTime() : Infinity;
            var bT = b.fecha_limite ? new Date(b.fecha_limite).getTime() : Infinity;
            return aT - bT;
        });
    }

    function filaPendiente(t, now) {
        var done = t.estado === 'completada';
        var venc = !done && t.fecha_limite && new Date(t.fecha_limite) < now;
        var row = document.createElement('div');
        row.className = 'wo4-fila' + (done ? ' done' : '') + (venc ? ' venc' : '');
        // El titulo se recorta en pantalla; completo va en el tooltip, porque
        // suele traer cliente y etapa antes del nombre del trabajo.
        var tit = t.titulo || 'Sin título';
        row.title = tit;
        row.innerHTML =
            '<span class="wo4-punto"></span>' +
            '<span class="wo4-fila-t">' + esc(tit) + '</span>' +
            '<span class="wo4-fila-d">' +
            (t.fecha_limite ? new Date(t.fecha_limite).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) : '') +
            '</span>';
        return row;
    }

    function vacio(msg, iconPath) {
        return '<div class="wo4-vacio-box">' +
            '<svg width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">' +
            iconPath + '</svg>' + msg + '</div>';
    }

    function verTodasBtn(inst, total, modo) {
        var more = document.createElement('div');
        more.style.cssText = 'padding:0.5rem 0 0;';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wo4-link';
        btn.textContent = 'Ver todas (' + total + ')';
        btn.addEventListener('click', function () {
            setFocus(inst);
            if (typeof window.woAbrirTodasTareas === 'function') {
                window.woAbrirTodasTareas(inst.oppId, modo);
                openSubWindowed(inst, 'widgetTodasTareas');
            }
        });
        more.appendChild(btn);
        return more;
    }

    function renderTareas(inst) {
        var container = q(inst, 'tareasList');
        container.innerHTML = '<div style="text-align:center;padding:1rem;color:#9CA3AF;font-size:0.8rem;">Cargando...</div>';
        var oppId = inst.oppId;

        fetch('/app/api/tareas/?oportunidad_id=' + oppId)
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;
                var tareas = data.tareas || data.results || [];
                if (!tareas.length) {
                    container.innerHTML = vacio('Sin tareas aún',
                        '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>');
                    return;
                }
                var now = new Date();
                ordenarPendientes(tareas, now);
                container.innerHTML = '';
                tareas.slice(0, TOPE_LISTA).forEach(function (t) {
                    var row = filaPendiente(t, now);
                    row.addEventListener('click', function () {
                        setFocus(inst);
                        if (typeof window.crmTaskVerDetalle === 'function') window.crmTaskVerDetalle(t.id);
                    });
                    container.appendChild(row);
                });
                var hechas = tareas.filter(function (t) { return t.estado === 'completada'; }).length;
                var res = document.createElement('div');
                res.className = 'wo4-resumen';
                res.textContent = hechas + ' de ' + tareas.length + ' completadas';
                container.appendChild(res);
                if (tareas.length > TOPE_LISTA) container.appendChild(verTodasBtn(inst, tareas.length, 'tareas'));
            })
            .catch(function () {
                if (!alive(inst)) return;
                container.innerHTML = '<div class="wo4-vacio">Error al cargar</div>';
            });
    }

    /* Actividades agendadas de la oportunidad (mitad derecha de la card). */

    function renderActividad(inst) {
        var container = q(inst, 'actividadList');
        var oppId = inst.oppId;
        container.innerHTML = '<div style="text-align:center;padding:1rem;color:#9CA3AF;font-size:0.8rem;">Cargando...</div>';

        fetch('/app/api/oportunidad/' + oppId + '/tareas/')
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;
                var acts = data.tareas || data.results || [];
                if (!acts.length) {
                    container.innerHTML = vacio('Sin actividades agendadas',
                        '<path d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/>');
                    return;
                }
                var now = new Date();
                ordenarPendientes(acts, now);
                container.innerHTML = '';
                acts.slice(0, TOPE_LISTA).forEach(function (t) {
                    var row = filaPendiente(t, now);
                    row.addEventListener('click', function () {
                        setFocus(inst);
                        if (typeof window.woVerActividad === 'function') {
                            window.woVerActividad(t.id);
                            openSubWindowed(inst, 'widgetOppVerActividad');
                        }
                    });
                    container.appendChild(row);
                });
                // Las completadas se acumulan en el cuadro, así que el tope se
                // alcanza tarde o temprano: mismo "Ver todas" que las tareas.
                if (acts.length > TOPE_LISTA) container.appendChild(verTodasBtn(inst, acts.length, 'actividades'));
            })
            .catch(function () {
                if (!alive(inst)) return;
                container.innerHTML = '<div class="wo4-vacio">Error al cargar</div>';
            });
    }

    /* ── Sección: Proyecto vinculado (port woRenderProyectoSection) ── */

    /* ── Conversación embebida (expediente vivo) ─────────────────────
       Feed compacto de la conversación de la oportunidad dentro del
       widget: notas, tarjetas de correo y eventos, con búsqueda, filtro
       por tipo y mensaje fijado. La versión completa (adjuntos, replies,
       menciones) sigue en el overlay (botón expandir). */
    function _convClasificar(m) {
        if (m.tipo === 'correo') return 'correo';
        // Lo que queda aquí es la bitácora importada de Bitrix24. Las actividades
        // del CRM ya no pasan por la conversación: viven en su cuadro, también
        // cuando se completan.
        if (m.es_bitrix || m.bitrix_tipo) return 'historial';
        return 'nota';
    }

    function loadConversacion(inst) {
        var feed = q(inst, 'convFeed');
        if (!feed) return;
        var oppId = inst.oppId;
        fetch('/app/api/oportunidad/' + oppId + '/chat/', { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;
                inst.convMsgs = data.mensajes || [];
                renderConvFeed(inst, true);
            })
            .catch(function () {
                if (feed) feed.innerHTML = '<div class="wo4-vacio">No se pudo cargar la conversación.</div>';
            });
    }

    function renderConvFeed(inst, scrollFondo) {
        var feed = q(inst, 'convFeed');
        var pinned = q(inst, 'convPinned');
        if (!feed) return;
        var msgs = inst.convMsgs || [];
        var filtro = inst.convFiltro || 'todo';
        var query = inst.convQuery || '';

        // Barra de fijado (siempre visible, independiente del filtro)
        var fijado = null;
        for (var i = 0; i < msgs.length; i++) {
            if (msgs[i].fijado) { fijado = msgs[i]; break; }
        }
        if (pinned) {
            if (fijado) {
                pinned.style.display = 'flex';
                pinned.style.cssText += ';align-items:flex-start;gap:8px;background:#FFF8E6;border:1px solid #F5DFA6;border-radius:10px;padding:8px 11px;margin-bottom:0.55rem;';
                pinned.innerHTML =
                    '<svg width="12" height="12" viewBox="0 0 24 24" fill="#B45309" stroke="#B45309" stroke-width="1" style="flex-shrink:0;margin-top:2px;"><path d="M12 2C10.9 2 10 2.9 10 4V9.5C10 10.3 9.3 11 8.5 11H7C5.9 11 5 11.9 5 13V14H11V20L12 22L13 20V14H19V13C19 11.9 18.1 11 17 11H15.5C14.7 11 14 10.3 14 9.5V4C14 2.9 13.1 2 12 2Z"/></svg>' +
                    '<div style="flex:1;min-width:0;">' +
                    '<div style="font-size:0.66rem;font-weight:800;color:#B45309;letter-spacing:0.04em;">FIJADO' + (fijado.nombre ? ' \u00b7 ' + esc(fijado.nombre) : '') + '</div>' +
                    '<div style="font-size:0.78rem;color:#1D1D1F;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;">' + esc(fijado.texto || '') + '</div>' +
                    '</div>' +
                    '<button type="button" data-conv-pin="' + fijado.id + '" title="Desfijar" style="border:none;background:none;color:#B45309;cursor:pointer;font-size:0.8rem;padding:2px;flex-shrink:0;">&times;</button>';
            } else {
                pinned.style.display = 'none';
            }
        }

        var visibles = msgs.filter(function (m) {
            var cls = _convClasificar(m);
            // "Todo" = lo que de verdad es conversación: correos y notas. La
            // bitácora importada de Bitrix24 solo sale en su propio filtro.
            if (filtro === 'todo') { if (cls === 'historial') return false; }
            else if (cls !== filtro) return false;
            if (query) {
                var blob = ((m.texto || '') + ' ' + (m.nombre || '') + ' ' + (m.asunto || '') + ' ' + (m.remitente_nombre || '')).toLowerCase();
                if (blob.indexOf(query) === -1) return false;
            }
            return true;
        });

        var cnt = q(inst, 'convCount');
        if (cnt) cnt.textContent = visibles.length
            ? visibles.length + (visibles.length === 1 ? ' registro' : ' registros') : '';

        if (!visibles.length) {
            feed.innerHTML = '<div class="wo4-feed-in"><div class="wo4-vacio" style="padding:2.5rem 0;text-align:center;">' +
                (query || filtro !== 'todo'
                    ? 'Sin resultados con este filtro.'
                    : 'Aquí aparecen los correos de esta oportunidad y las notas del equipo.') + '</div></div>';
            return;
        }

        /* Separadores por día: el feed se lee como una bitácora, no como una
           lista corrida. La fecha viene ya formateada del servidor
           (dd/mm/aaaa hh:mm), así que se parte por el día. */
        var MESES = ['enero','febrero','marzo','abril','mayo','junio','julio',
                     'agosto','septiembre','octubre','noviembre','diciembre'];
        function diaDe(fecha) {
            var m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(fecha || '');
            if (!m) return '';
            return parseInt(m[1], 10) + ' ' + MESES[parseInt(m[2], 10) - 1] + ' ' + m[3];
        }
        function horaDe(fecha) {
            var m = /(\d{2}:\d{2})$/.exec(fecha || '');
            return m ? m[1] : '';
        }

        var h = '';
        var diaPrev = null;
        visibles.forEach(function (m) {
            var dia = diaDe(m.fecha);
            if (dia && dia !== diaPrev) {
                h += '<div class="wo4-dia"><span>' + esc(dia) + '</span></div>';
                diaPrev = dia;
            }
            var cls = _convClasificar(m);

            if (cls === 'correo') {
                var esEnv = (m.direccion || '').toUpperCase() === 'SENT';
                h += '<div class="wo4-msg" onclick="if(typeof woCorreoVerDetalle===\'function\')woCorreoVerDetalle(' + m.id + ')">' +
                    '<span class="wo4-msg-ic ' + (esEnv ? 'sale' : 'entra') + '">' +
                    (esEnv
                        ? '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>'
                        : '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><polyline points="3 7 12 13 21 7"/></svg>') +
                    '</span><div class="wo4-msg-b">' +
                    '<div class="wo4-msg-h">' + esc(m.remitente_nombre || m.nombre || (esEnv ? 'Enviado' : 'Recibido')) +
                    '<time>· Correo ' + (esEnv ? 'enviado' : 'recibido') + ' · ' + esc(horaDe(m.fecha)) + '</time></div>' +
                    '<div class="wo4-msg-x"><a>' + esc(m.asunto || '(sin asunto)') + '</a></div>' +
                    '</div></div>';
                return;
            }

            if (cls === 'historial') {
                h += '<div class="wo4-msg wo4-msg-sys"><span class="wo4-msg-ic">' +
                    '<svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>' +
                    '</span><div class="wo4-msg-b">' +
                    '<div class="wo4-msg-h">Bitácora<time>· ' + esc(horaDe(m.fecha)) + '</time></div>' +
                    '<div class="wo4-msg-x">' + esc((m.texto || '').replace(/^\[[^\]]*\]\s*/, '').split('|')[0]) + '</div>' +
                    '</div></div>';
                return;
            }

            // Nota del equipo
            var mio = !!m.es_mio;
            var cita = '';
            if (m.reply_to) {
                cita = '<div class="wo4-cita"><span class="wo4-cita-n">' + esc(m.reply_to.nombre || '') + '</span>' +
                    esc(m.reply_to.texto || (m.reply_to.tiene_imagen ? 'Archivo adjunto' : '')) + '</div>';
            }
            // La imagen del mensaje. Sin esto la burbuja salia vacia: el
            // archivo se guardaba bien pero no se pintaba en ningun lado.
            var adj = '';
            if (m.imagen_url) {
                var esImg = !m.imagen_nombre || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(m.imagen_nombre);
                adj = esImg
                    ? '<a class="wo4-burbuja-img" href="' + esc(m.imagen_url) + '" target="_blank" rel="noopener">' +
                      '<img src="' + esc(m.imagen_url) + '" alt="' + esc(m.imagen_nombre || 'Adjunto') + '" loading="lazy"></a>'
                    : '<a class="wo4-burbuja-file" href="' + esc(m.imagen_url) + '" target="_blank" rel="noopener">' +
                      '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
                      esc(m.imagen_nombre || 'Archivo adjunto') + '</a>';
            }
            h += '<div class="wo4-nota' + (mio ? ' mia' : '') + '">' +
                '<div class="wo4-nota-row">' +
                '<div class="wo4-burbuja">' + cita + adj + esc(m.texto || '') +
                (m.editado ? '<span class="wo4-editado">· editado</span>' : '') +
                '<button type="button" data-conv-pin="' + m.id + '" class="wo-conv-pinbtn' + (m.fijado ? ' is-pinned' : '') + '" title="' + (m.fijado ? 'Desfijar' : 'Fijar mensaje') + '">' +
                '<svg width="11" height="11" viewBox="0 0 24 24" fill="' + (m.fijado ? '#B45309' : 'none') + '" stroke="currentColor" stroke-width="1.6"><path d="M12 2C10.9 2 10 2.9 10 4V9.5C10 10.3 9.3 11 8.5 11H7C5.9 11 5 11.9 5 13V14H11V20L12 22L13 20V14H19V13C19 11.9 18.1 11 17 11H15.5C14.7 11 14 10.3 14 9.5V4C14 2.9 13.1 2 12 2Z"/></svg>' +
                '</button></div>' +
                '<button type="button" class="wo4-msg-mas" data-conv-mas="' + m.id + '" title="Opciones del mensaje" aria-haspopup="true">' +
                '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>' +
                '</button>' +
                '</div>' +
                '<div class="wo4-nota-meta">' + esc(m.nombre || '') + ' · Nota · ' + esc(horaDe(m.fecha)) + '</div>' +
                '</div>';
        });
        feed.innerHTML = '<div class="wo4-feed-in">' + h + '</div>';
        if (scrollFondo) feed.scrollTop = feed.scrollHeight;

        // Pin: delegación local (feed + barra de fijado se regeneran juntos)
        var wire = function (contEl) {
            if (!contEl) return;
            contEl.querySelectorAll('[data-conv-pin]').forEach(function (btn) {
                btn.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    var msgId = btn.getAttribute('data-conv-pin');
                    fetch('/app/api/oportunidad/' + inst.oppId + '/chat/mensaje/' + msgId + '/fijar/', {
                        method: 'POST', headers: { 'X-CSRFToken': csrf() },
                    })
                        .then(function (r) { return r.json(); })
                        .then(function (d) { if (d && d.success) loadConversacion(inst); });
                });
            });
        };
        wire(feed);
        wire(pinned);

        // Menú de los 3 puntos: responder siempre, editar y borrar solo lo propio.
        feed.querySelectorAll('[data-conv-mas]').forEach(function (btn) {
            btn.addEventListener('click', function (ev) {
                ev.stopPropagation();
                var id = parseInt(btn.getAttribute('data-conv-mas'), 10);
                var msg = null;
                for (var i = 0; i < msgs.length; i++) { if (msgs[i].id === id) { msg = msgs[i]; break; } }
                if (msg) abrirMenuMensaje(inst, btn, msg);
            });
        });
    }

    /* Menú flotante de un mensaje. Vive pegado al botón que lo abrió y se cierra
       al elegir, al hacer clic fuera o con Escape. Se monta en el widget (no en
       el body) para que herede el z-index de la ventana. */
    function cerrarMenuMensaje(inst) {
        if (inst._convMenu) { inst._convMenu.remove(); inst._convMenu = null; }
        if (inst._convMenuOff) { inst._convMenuOff(); inst._convMenuOff = null; }
    }

    function abrirMenuMensaje(inst, btn, msg) {
        cerrarMenuMensaje(inst);
        var opts = [{ txt: 'Responder', act: 'responder' }];
        if (msg.es_mio) {
            opts.push({ txt: 'Editar', act: 'editar' });
            opts.push({ txt: 'Eliminar', act: 'eliminar', peligro: true });
        }

        var menu = document.createElement('div');
        menu.className = 'wo4-msgmenu';
        menu.innerHTML = opts.map(function (o) {
            return '<button type="button" class="wo4-msgmenu-it' + (o.peligro ? ' peligro' : '') +
                '" data-op="' + o.act + '">' + o.txt + '</button>';
        }).join('');

        // Cuelga del cuadro de la conversación, NO del overlay: en modo ventana
        // el overlay lleva pointer-events:none y el menú quedaría muerto.
        var raiz = btn.closest('.wo4-conv') || inst.root;
        raiz.appendChild(menu);
        var rb = btn.getBoundingClientRect();
        var rr = raiz.getBoundingClientRect();
        // Si abajo no cabe, se despliega hacia arriba.
        var cabeAbajo = (rb.bottom + 4 + menu.offsetHeight) <= rr.bottom;
        menu.style.top = cabeAbajo
            ? (rb.bottom - rr.top + 4) + 'px'
            : (rb.top - rr.top - menu.offsetHeight - 4) + 'px';
        // Anclado por la derecha del botón para no salirse por el borde.
        menu.style.left = Math.max(6, rb.right - rr.left - menu.offsetWidth) + 'px';
        inst._convMenu = menu;

        menu.addEventListener('click', function (ev) {
            var it = ev.target.closest('[data-op]');
            if (!it) return;
            var op = it.getAttribute('data-op');
            cerrarMenuMensaje(inst);
            if (op === 'responder') responderMensaje(inst, msg);
            else if (op === 'editar') editarMensaje(inst, msg);
            else if (op === 'eliminar') eliminarMensaje(inst, msg);
        });

        var fuera = function (ev) { if (!menu.contains(ev.target)) cerrarMenuMensaje(inst); };
        var escKey = function (ev) { if (ev.key === 'Escape') cerrarMenuMensaje(inst); };
        setTimeout(function () {
            document.addEventListener('mousedown', fuera);
            document.addEventListener('keydown', escKey);
        }, 0);
        inst._convMenuOff = function () {
            document.removeEventListener('mousedown', fuera);
            document.removeEventListener('keydown', escKey);
        };
    }

    function responderMensaje(inst, msg) {
        inst.convReplyTo = msg;
        pintarBarraRespuesta(inst);
        var input = q(inst, 'convInput');
        if (input) input.focus();
    }

    function cancelarRespuesta(inst) {
        inst.convReplyTo = null;
        pintarBarraRespuesta(inst);
    }

    function pintarBarraRespuesta(inst) {
        var barra = q(inst, 'convReplyBar');
        if (!barra) return;
        var msg = inst.convReplyTo;
        if (!msg) { barra.style.display = 'none'; barra.innerHTML = ''; return; }
        var trozo = (msg.texto || '').slice(0, 60);
        barra.style.display = 'flex';
        barra.innerHTML =
            '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>' +
            '<span class="wo4-reply-t">Respondiendo a <b>' + esc(msg.nombre || '') + '</b>' +
            (trozo ? ': ' + esc(trozo) + ((msg.texto || '').length > 60 ? '…' : '') : '') + '</span>' +
            '<button type="button" class="wo4-reply-x" data-action="conv-cancelar-respuesta" title="Cancelar respuesta">' +
            '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>';
    }

    function editarMensaje(inst, msg) {
        var nuevo = window.prompt('Editar mensaje', msg.texto || '');
        if (nuevo === null) return;
        nuevo = nuevo.trim();
        if (!nuevo || nuevo === msg.texto) return;
        fetch('/app/api/oportunidad/' + inst.oppId + '/chat/mensaje/' + msg.id + '/', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf() },
            body: JSON.stringify({ texto: nuevo }),
        })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (d && d.success) loadConversacion(inst);
                else notify((d && d.error) || 'No se pudo editar el mensaje', 'error');
            })
            .catch(function () { notify('No se pudo editar el mensaje', 'error'); });
    }

    function eliminarMensaje(inst, msg) {
        if (!window.confirm('¿Eliminar este mensaje? No se puede deshacer.')) return;
        fetch('/app/api/oportunidad/' + inst.oppId + '/chat/mensaje/' + msg.id + '/', {
            method: 'DELETE', headers: { 'X-CSRFToken': csrf() },
        })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (d && d.success) {
                    if (inst.convReplyTo && inst.convReplyTo.id === msg.id) cancelarRespuesta(inst);
                    loadConversacion(inst);
                } else notify((d && d.error) || 'No se pudo eliminar el mensaje', 'error');
            })
            .catch(function () { notify('No se pudo eliminar el mensaje', 'error'); });
    }

    /* Adjuntos del composer embebido: un mensaje por archivo, en serie para
       no disparar N peticiones a la vez. El texto que haya escrito el usuario
       viaja con el primero (mismo criterio que woConvSendMessage del overlay). */
    // ── Adjuntos EN ESPERA ──
    // Pegar o elegir un archivo ya no lo manda de inmediato: se queda en una
    // tira sobre el compositor, con su miniatura y una X para quitarlo. Se va
    // con el boton de enviar, junto al texto que se escriba. Antes salia solo,
    // sin oportunidad de revisarlo ni de acompañarlo con una nota.
    function encolarAdjuntos(inst, fileList) {
        var files = fileList && fileList.length ? Array.prototype.slice.call(fileList) : [];
        if (!files.length) return;
        inst._convPend = (inst._convPend || []).concat(files);
        pintarPendientes(inst);
        var input = q(inst, 'convInput');
        if (input) input.focus();
    }

    function quitarPendiente(inst, i) {
        if (!inst._convPend) return;
        inst._convPend.splice(i, 1);
        pintarPendientes(inst);
    }

    function pintarPendientes(inst) {
        var caja = q(inst, 'convPend');
        if (!caja) return;
        var files = inst._convPend || [];
        if (!files.length) {
            caja.style.display = 'none';
            caja.innerHTML = '';
            return;
        }
        caja.style.display = '';
        caja.innerHTML = '';
        files.forEach(function (f, i) {
            var chip = document.createElement('div');
            chip.className = 'wo4-pend';
            var esImg = /^image\//.test(f.type || '');
            chip.innerHTML =
                (esImg ? '<img alt="">' : '<span class="wo4-pend-ic">' +
                    '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>') +
                '<span class="wo4-pend-n">' + esc(f.name || 'archivo') + '</span>' +
                '<button type="button" class="wo4-pend-x" title="Quitar">&times;</button>';
            if (esImg) {
                var url = URL.createObjectURL(f);
                var img = chip.querySelector('img');
                img.src = url;
                // La miniatura se libera al soltarla, para no dejar memoria colgando.
                img.onload = function () { URL.revokeObjectURL(url); };
            }
            chip.querySelector('.wo4-pend-x').onclick = function () { quitarPendiente(inst, i); };
            caja.appendChild(chip);
        });
    }

    function subirAdjuntosConv(inst, fileList) {
        var files = fileList && fileList.length ? Array.prototype.slice.call(fileList) : [];
        if (!files.length) return;
        var input = q(inst, 'convInput');
        var texto = input ? input.value.trim() : '';
        if (input) input.value = '';
        var oppId = inst.oppId;

        function enviarUno(archivo, txt) {
            var fd = new FormData();
            if (txt) fd.append('texto', txt);
            fd.append('imagen', archivo);
            return fetch('/app/api/oportunidad/' + oppId + '/chat/', {
                method: 'POST', body: fd,
                headers: { 'X-CSRFToken': csrf() },
            });
        }

        var chain = enviarUno(files[0], texto);
        for (var i = 1; i < files.length; i++) {
            (function (f) {
                chain = chain.then(function () { return enviarUno(f, ''); });
            })(files[i]);
        }
        chain.then(function () {
            if (alive(inst) && inst.oppId === oppId) loadConversacion(inst);
        }).catch(function () {
            notify('No se pudo adjuntar el archivo', 'error');
            if (input && texto) input.value = texto;
        });
    }

    function enviarNotaConv(inst) {
        // Si hay adjuntos esperando, se van con este envio y se llevan el texto.
        if (inst._convPend && inst._convPend.length) {
            var pend = inst._convPend;
            inst._convPend = [];
            pintarPendientes(inst);
            subirAdjuntosConv(inst, pend);
            return;
        }
        var input = q(inst, 'convInput');
        if (!input) return;
        var texto = input.value.trim();
        if (!texto) return;
        input.value = '';
        var fd = new FormData();
        fd.append('texto', texto);
        var replyTo = inst.convReplyTo;
        if (replyTo) fd.append('reply_to_id', replyTo.id);
        cancelarRespuesta(inst);
        fetch('/app/api/oportunidad/' + inst.oppId + '/chat/', {
            method: 'POST', body: fd,
            headers: { 'X-CSRFToken': csrf() },
        })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (d && d.success) loadConversacion(inst);
                else {
                    // restaurar si falló, incluida la respuesta que se estaba dando
                    input.value = texto;
                    if (replyTo) responderMensaje(inst, replyTo);
                }
            })
            .catch(function () {
                input.value = texto;
                if (replyTo) responderMensaje(inst, replyTo);
            });
    }

    /* Proyecto: vive en el header, junto al título — ahí tiene el ancho para
       mostrar el nombre completo. Clic → abre el proyecto; si no hay ninguno
       vinculado, el atajo para vincularlo. */
    /* Proyecto: cuando existe se muestra como RUTA en el encabezado (ahí
       cabe el nombre completo, que suele ser largo); cuando no, aparece la
       tarjeta del lateral con el atajo para vincularlo. Nunca los dos. */
    /* El cuadro ahora es permanente: además del proyecto carga el tipo de
       venta, que vivía en la franja. En las de runrate no se buscan proyectos
       vinculados, pero el cuadro se queda con el tipo y el atajo de vincular. */
    function renderProyecto(inst, d) {
        var tipo = d && d.tipo_negociacion;
        var esProyecto = (tipo === 'proyecto' || tipo === 'bitrix_proyecto');
        q(inst, 'proyectoHeader').style.display = 'none';
        q(inst, 'proyectoCard').style.display = '';
        if (esProyecto) {
            cargarProyectos(inst);
        } else {
            q(inst, 'proyectoList').innerHTML =
                '<div class="wo4-vacio">Sin proyecto vinculado</div>';
        }
    }

    function cargarProyectos(inst) {
        var ruta = q(inst, 'proyectoHeader');
        var card = q(inst, 'proyectoCard');
        var lista = q(inst, 'proyectoList');
        var oppId = inst.oppId;

        fetch('/app/api/oportunidad/' + oppId + '/proyectos-ligados/', { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;
                var proys = (data && data.success && data.proyectos) || [];

                if (!proys.length) {
                    card.style.display = '';
                    lista.innerHTML = '<div class="wo4-vacio">Sin proyecto vinculado</div>';
                    return;
                }

                var p = proys[0];
                ruta.style.display = 'inline-flex';
                ruta.innerHTML = '';
                var a = document.createElement('button');
                a.type = 'button';
                a.className = 'wo4-crumb-link';
                a.title = 'Abrir proyecto: ' + (p.nombre || '');
                a.innerHTML =
                    '<svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">' +
                    '<path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>' +
                    '<span>' + esc(p.nombre || 'Proyecto') + '</span>';
                a.addEventListener('click', function () {
                    if (typeof window.proyectosVerDetalle === 'function') {
                        // El widget de proyecto necesita el foco: si esta instancia
                        // está en modo modal se cierra; en ventana ambos conviven.
                        if (!isWindowed(inst)) doClose(inst);
                        window.proyectosVerDetalle(p.id);
                    } else {
                        window.location.href = '/app/home/?tab=proyectos&proyecto_id=' + p.id;
                    }
                });
                ruta.appendChild(a);
            })
            .catch(function () {
                if (!alive(inst)) return;
                card.style.display = '';
                lista.innerHTML = '<div class="wo4-vacio">No se pudo cargar</div>';
            });
    }

    /* Ventana de cotizaciones: mismo molde que el gestor de Drive — franja de
       encabezado (con .wo-header, que es lo que pintan los temas), acción
       principal, buscador y la lista completa con sus botones. Se construye al
       vuelo y se destruye al cerrar, así cada oportunidad abre la suya. */
    function abrirTodasCotizaciones(inst) {
        var previo = document.getElementById('wo4CotOverlay');
        if (previo) previo.remove();

        var cots = (inst.data && inst.data.cotizaciones) || [];
        var ing = !!inst.soloConsulta;
        var ov = document.createElement('div');
        ov.id = 'wo4CotOverlay';
        // .widget-overlay nace con display:none — la clase 'active' es la que
        // lo muestra, convención del resto de overlays del CRM.
        ov.className = 'widget-overlay active opp-v4 wo4-cotwin';
        ov.innerHTML =
            '<div class="widget-card wo4-cotwin-card" style="width:1400px;max-width:95vw;height:84vh;' +
            'display:flex;flex-direction:column;background:#F9FAFB;overflow:hidden;">' +
            '<div class="wo-header wo4-cotwin-head">' +
            '<div class="wo-header-top">' +
            '<div style="display:flex;align-items:center;gap:0.75rem;min-width:0;">' +
            '<div class="wo4-cotwin-ico">' +
            '<svg width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">' +
            '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
            '</div><div style="min-width:0;">' +
            '<h2 class="wo4-cotwin-t">Cotizaciones de la Oportunidad</h2>' +
            '</div></div>' +
            '<button type="button" class="widget-close" data-cerrar>&times;</button>' +
            '</div>' +
            // Acciones dentro de la franja, como el gestor de Drive
            '<div class="wo4-cotwin-acts">' +
            (ing ? '<span></span>' :
                '<button type="button" class="wo4-cotwin-nueva" data-nueva>' +
                '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">' +
                '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>Nueva cotización</button>') +
            '</div>' +
            '</div>' +
            // Barra blanca de búsqueda, debajo de la franja
            '<div class="wo4-cotwin-bar">' +
            '<div class="wo4-buscar wo4-cotwin-buscar">' +
            '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>' +
            '<input type="text" data-buscar placeholder="Buscar cotizaciones..."></div>' +
            '<span class="wo4-cotwin-n" data-conteo></span>' +
            '</div>' +
            '<div class="wo4-cotwin-body"><div class="wo4-cotwin-grid" data-lista></div></div>' +
            '</div>';
        document.body.appendChild(ov);

        var lista = ov.querySelector('[data-lista]');
        var conteo = ov.querySelector('[data-conteo]');

        function pintar(filtro) {
            var t = (filtro || '').trim().toLowerCase();
            lista.innerHTML = '';
            var vis = cots.filter(function (c) {
                if (!t) return true;
                var blob = ('COT-' + c.id + ' ' + (c.fecha || '') + ' ' + (c.total || '')).toLowerCase();
                return blob.indexOf(t) !== -1;
            });
            if (!vis.length) {
                lista.innerHTML = '<div class="wo4-vacio" style="padding:3rem;text-align:center;grid-column:1/-1;">' +
                    (t ? 'Sin resultados para esa búsqueda.' : 'Sin cotizaciones aún') + '</div>';
            } else {
                pintarCotizaciones(inst, lista, vis);
            }
            conteo.textContent = vis.length + (vis.length === 1 ? ' cotización' : ' cotizaciones');
        }
        pintar('');

        ov.querySelector('[data-buscar]').addEventListener('input', function () { pintar(this.value); });
        var btnNueva = ov.querySelector('[data-nueva]');
        if (btnNueva) btnNueva.addEventListener('click', function () {
            cerrar();
            setFocus(inst);
            openCotizadorV2(inst.oppId, inst);
        });

        function cerrar() { ov.remove(); document.removeEventListener('keydown', esc); }
        function esc(e) { if (e.key === 'Escape') cerrar(); }
        ov.querySelector('[data-cerrar]').addEventListener('click', cerrar);
        ov.addEventListener('click', function (e) { if (e.target === ov) cerrar(); });
        document.addEventListener('keydown', esc);
    }

    /* ── Drive embebido bajo Cotizaciones ─────────────────────────────
       Los primeros archivos a la vista, con atajo para subir y para abrir
       la carpeta completa (el gestor singleton sigue siendo el que manda). */

    var TOPE_DRIVE = 3;

    function renderDrive(inst) {
        var cont = q(inst, 'driveList');
        var oppId = inst.oppId;
        cont.innerHTML = '<div class="wo4-vacio">Cargando…</div>';

        // "recientes": los últimos archivos estén donde estén. Pedir solo la
        // raíz dejaba el bloque vacío en oportunidades con todo en carpetas.
        fetch('/app/api/oportunidad/' + oppId + '/drive/?recientes=' + TOPE_DRIVE, { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!alive(inst) || inst.oppId !== oppId) return;
                var archivos = (data && data.recientes) || [];
                if (!archivos.length) {
                    cont.innerHTML = '<div class="wo4-vacio">Sin archivos</div>';
                    return;
                }
                cont.innerHTML = '';
                archivos.forEach(function (a) {
                    var row = document.createElement('a');
                    row.className = 'wo4-arch';
                    row.href = a.url;
                    row.target = '_blank';
                    row.rel = 'noopener';
                    row.title = (a.carpeta ? a.carpeta + ' / ' : '') + (a.nombre || '');
                    row.innerHTML =
                        '<svg width="13" height="13" fill="none" stroke="#86868B" stroke-width="1.8" viewBox="0 0 24 24" style="flex-shrink:0;">' +
                        '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
                        '<span class="wo4-arch-n">' + esc(a.nombre || 'Archivo') + '</span>' +
                        (a.carpeta ? '<span class="wo4-arch-c">' + esc(a.carpeta) + '</span>' : '') +
                        '<span class="wo4-arch-e">' + esc((a.extension || '').toUpperCase()) + '</span>';
                    cont.appendChild(row);
                });
                var resto = (data.total || archivos.length) - archivos.length;
                if (resto > 0) {
                    var mas = document.createElement('button');
                    mas.type = 'button';
                    mas.className = 'wo4-link';
                    mas.setAttribute('data-action', 'abrir-drive');
                    mas.textContent = 'Ver ' + resto + ' más';
                    cont.appendChild(mas);
                }
            })
            .catch(function () {
                if (!alive(inst)) return;
                cont.innerHTML = '<div class="wo4-vacio">No se pudo cargar</div>';
            });
    }

    /* Vuelve a leer la oportunidad y repinta SOLO el monto y su etiqueta.
       No se hace un load() completo para no perder lo que el usuario tenga a
       medias (una nota escrita, un campo en edición). */
    function recargarMonto(inst, oppId) {
        fetch('/app/api/oportunidad-detalle-crm/' + oppId + '/', { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) {
                if (!d || !alive(inst) || inst.oppId !== oppId) return;
                inst.data.monto = d.monto;
                inst.data.monto_origen = d.monto_origen;
                inst.data.po_count = d.po_count;
                pintarMonto(inst, d);
            })
            .catch(function () { /* el monto se verá al reabrir */ });
    }

    /* El monto y su etiqueta: de dónde salió la cifra. Mientras no haya PO en
       el Drive manda el subtotal de la cotización; en cuanto entra una, el
       monto pasa a ser la suma de las POs, que es lo que de verdad nos van a
       comprar. */
    function pintarMonto(inst, d) {
        var montoNum = Number(d.monto) || 0;
        q(inst, 'monto').textContent = '$' + montoNum.toLocaleString('es-MX', { minimumFractionDigits: 0 });
        var montoLbl = q(inst, 'montoLbl');
        if (!montoLbl) return;
        var conPo = d.monto_origen === 'po';
        var nPo = d.po_count || 0;
        montoLbl.textContent = conPo
            ? ('Monto de oportunidad (PO' + (nPo > 1 ? ' ×' + nPo : '') + ')')
            : 'Monto sin IVA (cotización)';
        montoLbl.title = conPo
            ? (nPo > 1
                ? 'Suma de las ' + nPo + ' órdenes de compra del cliente en el Drive'
                : 'Tomado de la orden de compra del cliente en el Drive')
            : 'Subtotal sin IVA de la última cotización. Cambiará cuando suba una PO al Drive.';
        montoLbl.classList.toggle('wo4-lbl-po', conPo);
        pintarUtilidad(inst, d);
    }

    // Utilidad = lo que dejan las POs menos las OC que le emitimos a
    // proveedores. Se queda en guion mientras no haya POs: sin ingreso no hay
    // porcentaje que calcular, y un 0% se leeria como "no ganamos nada".
    function pintarUtilidad(inst, d) {
        var val = q(inst, 'utilidadPct');
        if (!val) return;
        var sub = q(inst, 'utilidadMonto');
        var caja = q(inst, 'utilBox');
        var pct = d.utilidad_pct;
        var money = function (n) {
            return '$' + (Number(n) || 0).toLocaleString('es-MX', { maximumFractionDigits: 0 });
        };

        if (pct === null || pct === undefined) {
            val.textContent = '—';
            if (sub) sub.textContent = d.oc_count
                ? 'falta la PO del cliente'
                : (d.po_count ? 'faltan las OC de proveedor' : 'sin PO ni OC');
            val.title = d.oc_count
                ? 'Hay OC de proveedor pero aun no hay PO del cliente: falta el ingreso.'
                : (d.po_count
                    ? 'Hay PO del cliente pero aun no hay OC de proveedores: falta el costo.'
                    : 'Se calcula cuando entren al Drive la PO del cliente y las OC de proveedores.');
            if (caja) caja.classList.remove('wo4-util-neg');
            return;
        }
        val.textContent = pct.toFixed(1).replace('.0', '') + '%';
        // El importe debajo del porcentaje: un 41% no dice si son mil o cien mil.
        if (sub) sub.textContent = money(d.utilidad_monto) + ' pesos mexicanos';
        val.title = money(d.po_total) + ' de PO \u2212 ' + money(d.oc_total) + ' de OC = '
            + money(d.utilidad_monto);
        // En rojo cuando el gasto se comio el ingreso.
        if (caja) caja.classList.toggle('wo4-util-neg', pct < 0);
    }

    function subirADrive(inst, fileList) {
        var files = fileList && fileList.length ? Array.prototype.slice.call(fileList) : [];
        if (!files.length) return;
        var oppId = inst.oppId;
        var cont = q(inst, 'driveList');
        cont.innerHTML = '<div class="wo4-vacio">Subiendo…</div>';

        // Si alguno resultó ser PO del cliente, el monto de la oportunidad
        // cambió en el servidor y hay que traerlo de nuevo: el render del
        // Drive solo repinta la lista de archivos.
        var huboPo = false;   // PO del cliente u OC de proveedor: ambas mueven las cifras

        function subirUno(f) {
            var fd = new FormData();
            fd.append('archivo', f);
            return fetch('/app/api/oportunidad/' + oppId + '/drive/archivos/', {
                method: 'POST', body: fd,
                credentials: 'same-origin',
                headers: { 'X-CSRFToken': csrf() },
            }).then(function (r) { return r.json(); }).then(function (d) {
                var po = d && d.archivo && d.archivo.po_cliente;
                if (po && po.monto) {
                    huboPo = true;
                    notify('Orden de compra del cliente detectada: $' +
                        Number(po.monto).toLocaleString('es-MX', { minimumFractionDigits: 2 }),
                        'success');
                }
                // Una OC de proveedor tambien mueve las cifras: baja la utilidad.
                var fin = d && d.archivo && d.archivo.financiero;
                if (fin && fin.tipo === 'oc' && fin.monto) {
                    huboPo = true;
                    notify('Orden de compra a proveedor detectada: $' +
                        Number(fin.monto).toLocaleString('es-MX', { minimumFractionDigits: 2 }) +
                        ' \u2014 se resta de la utilidad', 'success');
                }
                return d;
            });
        }

        var chain = subirUno(files[0]);
        for (var i = 1; i < files.length; i++) {
            (function (f) { chain = chain.then(function () { return subirUno(f); }); })(files[i]);
        }
        chain.then(function () {
            if (!alive(inst) || inst.oppId !== oppId) return;
            if (!huboPo) {
                notify(files.length > 1 ? files.length + ' archivos subidos' : 'Archivo subido', 'success');
            }
            renderDrive(inst);
            // Recargar la oportunidad para que el monto, su etiqueta y la
            // utilidad reflejen el documento recién detectado.
            if (huboPo) recargarMonto(inst, oppId);
        }).catch(function () {
            notify('No se pudo subir el archivo', 'error');
            if (alive(inst)) renderDrive(inst);
        });
    }

    // Modal de vincular: reusa el DOM singleton #wopVincularModal pero con
    // wiring propio (el legacy escucha #woBtnVincularProyecto, que el v2 no
    // tiene, así que no hay doble manejo).
    var vincULTimer = null;
    function abrirVincularProyecto(inst) {
        var modal = document.getElementById('wopVincularModal');
        if (!modal) { notify('Modal de vincular no disponible', 'error'); return; }
        modal.classList.add('open');
        var input = document.getElementById('wopSearchProyectos');
        var resWrap = document.getElementById('wopSearchResultados');

        function renderResultados(proys) {
            if (!resWrap) return;
            if (!proys.length) {
                resWrap.innerHTML = '<div style="color:#86868B;font-size:0.84rem;padding:8px;">Sin resultados</div>';
                return;
            }
            resWrap.innerHTML = '';
            proys.forEach(function (p) {
                var item = document.createElement('div');
                item.className = 'wop-search-result';
                item.innerHTML =
                    '<div class="wop-search-result-name">' + esc(p.nombre) + '</div>' +
                    '<div class="wop-search-result-meta">' + esc(p.tipo_label) + '</div>';
                item.addEventListener('click', function () {
                    fetch('/app/api/oportunidad/' + inst.oppId + '/proyectos-ligados/', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf() },
                        body: JSON.stringify({ proyecto_id: p.id }),
                    }).then(function (r) { return r.json(); }).then(function (resp) {
                        if (resp && resp.success) {
                            modal.classList.remove('open');
                            cargarProyectos(inst);
                        } else {
                            notify('No se pudo vincular.', 'error');
                        }
                    });
                });
                resWrap.appendChild(item);
            });
        }

        function buscar(qStr) {
            if (resWrap) resWrap.innerHTML = '<div style="color:#86868B;font-size:0.84rem;padding:8px;">Buscando…</div>';
            fetch('/app/api/proyectos-ligados/buscar/?q=' + encodeURIComponent(qStr || ''), { credentials: 'same-origin' })
                .then(function (r) { return r.json(); })
                .then(function (data) { renderResultados((data && data.proyectos) || []); })
                .catch(function () {
                    if (resWrap) resWrap.innerHTML = '<div style="color:#FF3B30;font-size:0.84rem;padding:8px;">Error de red</div>';
                });
        }

        if (input) {
            input.value = '';
            input.focus();
            input.oninput = function () {
                clearTimeout(vincULTimer);
                vincULTimer = setTimeout(function () { buscar(input.value); }, 200);
            };
        }
        buscar('');
    }

    /* ── Cotizador instanciado ────────────────────────────────────────
       El cotizador legacy (#widgetCotizador) es un singleton: abrirlo
       para otra opp reemplaza el anterior. Aquí cada cotización abierta
       es su propia ventana-iframe (key 'opp:<id>' al crear, 'cot:<id>'
       al editar), integrada con widget_window. El iframe postea
       {type:'cotizacion-created'} al guardar (protocolo legacy). */

    var cotWindows = {};  // key -> overlay

    function openCotWindow(key, src, titulo, inst, opts) {
        var existing = cotWindows[key];
        if (existing && document.body.contains(existing)) {
            existing.classList.remove('ww-minimized');
            existing.style.display = 'flex';
            if (window.crmWidgetStack) {
                window.crmWidgetStack.remove(existing);
                window.crmWidgetStack.push(existing);
            }
            return existing;
        }

        var ov = document.createElement('div');
        ov.className = 'widget-overlay oppv2-cot';
        ov.setAttribute('data-widget-title', titulo);
        ov.innerHTML =
            '<div class="widget-card widget-card-cotizador">' +
            '<div class="wo-header" style="padding:1rem 1.5rem 0.75rem;border-bottom:1px solid #F2F2F7;display:flex;justify-content:space-between;align-items:center;flex-shrink:0;">' +
            '<div data-cot-title style="font-size:1.05rem;font-weight:700;color:#1D1D1F;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;"></div>' +
            '<button type="button" class="widget-close">&times;</button>' +
            '</div>' +
            '<iframe class="cotizador-iframe"></iframe>' +
            '</div>';
        ov.querySelector('[data-cot-title]').textContent = titulo;
        ov.querySelector('iframe').src = src;
        ov.querySelector('.widget-close').addEventListener('click', function (ev) {
            ev.stopPropagation();
            closeCotWindow(key);
        });
        ov._oppV2CotKey = key;
        ov._oppV2Inst = inst || null;

        document.body.appendChild(ov);
        ov.style.display = 'flex';  // widget_stack lo registra solo
        cotWindows[key] = ov;
        if (window.crmWidgetWindow) {
            try { window.crmWidgetWindow.enhance(ov); } catch (e) { }
        }
        // Si la opp está en modo ventana, el cotizador también nace como
        // ventana (encimada con offset) para no tapar a las demás.
        // opts.forceWindow: nace como ventana sin opp ligada (p.ej. las
        // ventanas de prospecto que abre prospecto_windows.js).
        if (((inst && isWindowed(inst)) || (opts && opts.forceWindow)) && window.crmWidgetWindow) {
            var vw = window.innerWidth, vh = window.innerHeight;
            var w = (opts && opts.w)
                ? Math.min(opts.w, vw - 24)
                : Math.min(Math.round(vw * ((opts && opts.wf) || 0.72)), (opts && opts.maxw) || 1400);
            var h = (opts && opts.h)
                ? Math.min(opts.h, vh - 24)
                : Math.round(vh * ((opts && opts.hf) || 0.86));
            var n = Object.keys(cotWindows).length;
            window.crmWidgetWindow.windowize(ov, (opts && opts.rect) || {
                x: Math.max(8, Math.min(60 + n * 30, vw - w - 12)),
                y: Math.max(6, Math.min(20 + n * 26, vh - h - 8)),
                w: w, h: h,
            });
        }
        return ov;
    }

    function closeCotWindow(key) {
        var ov = cotWindows[key];
        if (!ov) return;
        delete cotWindows[key];
        var inst = ov._oppV2Inst;
        ov.classList.add('closing');
        setTimeout(function () {
            if (window.crmWidgetStack) window.crmWidgetStack.remove(ov);
            ov.remove();
        }, 200);
        // Refrescar la opp ligada (lista de cotizaciones) + kanban — SOLO
        // al cerrar un cotizador (pudo crear/editar una cotización). Las
        // ventanas de drive no cambian la card de la opp: recargarla hacía
        // un flash de "Cargando oportunidad" gratuito al cerrar el drive.
        var esCotizador = String(key).indexOf('drive:') !== 0;
        if (esCotizador) {
            if (inst && alive(inst) && isVisible(inst)) load(inst, inst.oppId);
            if (window.crmDataBus && inst) window.crmDataBus.emit('oportunidad', 'update', inst ? inst.oppId : null);
        }
    }

    function openCotizadorV2(oppId, inst) {
        var id = parseInt(String(oppId).replace(/[^\d]/g, ''), 10);
        if (!id) return;
        if (!inst) {
            inst = liveInstances().find(function (i) { return i.oppId === id; }) || null;
        }
        var titulo = 'Cotizar — ' + ((inst && inst.data && inst.data.oportunidad) || ('Oportunidad #' + id));
        openCotWindow('opp:' + id, '/app/crear-cotizacion/oportunidad/' + id + '/?widget_mode=1', titulo, inst);
    }

    function openEditCotizacionV2(cotId, inst) {
        var id = parseInt(String(cotId).replace(/[^\d]/g, ''), 10);
        if (!id) return;
        openCotWindow('cot:' + id, '/app/cotizacion/' + id + '/editar/?widget_mode=1', 'Editar cotización #' + id, inst || null);
    }

    // Infraestructura de ventanas-iframe expuesta para otros módulos
    // (prospecto_windows.js la usa para el multi-prospecto).
    window.crmIframeWindow = {
        open: openCotWindow,
        close: closeCotWindow,
        get: function (key) { return cotWindows[key] || null; },
        // Descriptores reabribles de las ventanas-iframe ABIERTAS (no
        // minimizadas-fantasma): {key, src, title}. Lo usa window_session.js
        // para el snapshot de restauración tras reload.
        list: function () {
            var out = [];
            for (var key in cotWindows) {
                var ov = cotWindows[key];
                if (!ov || !document.body.contains(ov)) continue;
                var ifr = ov.querySelector('iframe');
                var t = ov.querySelector('[data-cot-title]');
                if (ifr && ifr.src) {
                    out.push({
                        key: key,
                        src: ifr.getAttribute('src') || ifr.src,
                        title: (t && t.textContent) || ov.getAttribute('data-widget-title') || '',
                    });
                }
            }
            return out;
        },
    };

    // Drive como ventana-iframe (key 'drive:<oppId>'): reabre/trae al
    // frente si ya existe — un drive POR oportunidad, simultáneos.
    function openDriveWindow(inst) {
        var titulo = 'Drive — ' + ((inst.data && inst.data.oportunidad) || ('Oportunidad #' + inst.oppId));
        // Ventana ancha y apaisada, como el resto de los widgets: el drive es
        // una tabla de archivos y con media pantalla se leía angosto.
        openCotWindow('drive:' + inst.oppId, '/app/widget/drive/' + inst.oppId + '/', titulo, inst,
            { wf: 0.74, maxw: 1400, hf: 0.82 });
    }

    // El iframe del cotizador postea 'cotizacion-created' al guardar:
    // identificar QUÉ ventana lo envió (e.source) y refrescar su opp.
    // Las páginas-iframe (idea/prospecto) postean su título real al cargar
    // — el marco nace con título genérico porque al click no lo conocemos.
    window.addEventListener('message', function (e) {
        if (!e.data || e.data.type !== 'widget-title' || !e.data.title) return;
        for (var key in cotWindows) {
            var ov = cotWindows[key];
            if (!ov || !document.body.contains(ov)) continue;
            var ifr = ov.querySelector('iframe');
            if (ifr && ifr.contentWindow === e.source) {
                var t = ov.querySelector('[data-cot-title]');
                if (t) t.textContent = String(e.data.title).slice(0, 120);
                return;
            }
        }
    });

    window.addEventListener('message', function (e) {
        if (!e.data || e.data.type !== 'cotizacion-created') return;
        for (var key in cotWindows) {
            var ov = cotWindows[key];
            if (!ov || !document.body.contains(ov)) continue;
            var ifr = ov.querySelector('iframe');
            if (ifr && ifr.contentWindow === e.source) {
                var inst = ov._oppV2Inst;
                if (inst && alive(inst) && isVisible(inst)) load(inst, inst.oppId);
                if (window.crmDataBus) {
                    window.crmDataBus.emit('cotizacion', 'create', null);
                    if (inst) window.crmDataBus.emit('oportunidad', 'update', inst.oppId);
                }
                return;
            }
        }
    });

    /* ── Data bus: refrescar instancias cuando cambian datos ──────── */

    var busTimers = {};
    function busDebounce(key, fn) {
        clearTimeout(busTimers[key]);
        busTimers[key] = setTimeout(fn, 600);
    }

    function wireBus() {
        if (!window.crmDataBus) return;
        // Cotizaciones: re-cargar el detalle de las instancias visibles
        // (el evento trae el id de la cotización, no de la opp).
        window.crmDataBus.on('cotizacion', function () {
            busDebounce('cot', function () {
                liveInstances().forEach(function (i) {
                    if (isVisible(i) && Object.keys(i.edited).length === 0) load(i, i.oppId);
                });
            });
        });
        // Tareas: refrescar las secciones de tareas/actividad.
        function refreshTareas() {
            busDebounce('tareas', function () {
                liveInstances().forEach(function (i) {
                    if (isVisible(i)) { renderTareas(i); renderActividad(i); }
                });
            });
        }
        window.crmDataBus.on('tarea', refreshTareas);
        window.crmDataBus.on('tarea-opp', refreshTareas);
        window.crmDataBus.on('actividad', refreshTareas);
        // Sync entre usuarios: si OTRO usuario edita una oportunidad que
        // tengo abierta, recargar esa instancia (sin pisar edición en curso;
        // el guard de 2s evita el doble reload cuando el cambio fue mío —
        // mis propios saves ya recargan vía load()).
        window.crmDataBus.on('oportunidad', function (detail) {
            if (!detail || !detail.id) return;
            busDebounce('opp-' + detail.id, function () {
                liveInstances().forEach(function (i) {
                    if (i.oppId !== detail.id) return;
                    if (!isVisible(i) && !isMinimized(i)) return;
                    if (Object.keys(i.edited).length > 0) return;       // edición en curso
                    if (i._lastLoad && Date.now() - i._lastLoad < 2000) return;  // recién cargada
                    load(i, i.oppId);
                });
            });
        });
    }

    /* ── API pública + takeover ───────────────────────────────────── */

    function takeoverActive() {
        try {
            if (window.localStorage && localStorage.getItem('opp_v2_off') === '1') return false;
        } catch (e) { }
        return !!document.getElementById('tplOppWidgetV2');
    }

    window.OppWidgetV2 = {
        get takeover() { return takeoverActive(); },
        open: open,
        openCotizador: openCotizadorV2,
        openEditCotizacion: openEditCotizacionV2,
        instances: function () { return liveInstances().slice(); },
        focused: function () { return focused; },
        // Recarga el feed de la Conversación sin recargar la página. Lo usa el
        // visor de actividades al guardar el resultado: el backend ya posteó el
        // mensaje "Actividad completada: …" al expediente, así que basta releer
        // el feed de la(s) instancia(s) de esa oportunidad para que aparezca al
        // instante. Sin oppId refresca todas las instancias vivas.
        refreshConversacion: function (oppId) {
            liveInstances().forEach(function (inst) {
                if (!oppId || String(inst.oppId) === String(oppId)) {
                    try { loadConversacion(inst); } catch (e) { }
                }
            });
        },
        close: function (oppId) {
            var inst = liveInstances().find(function (i) { return i.oppId === oppId; });
            if (inst) close(inst, true);
        },
    };

    // Globals: este script carga DESPUÉS de crm_main.js, así que gana la
    // asignación. Si el takeover está apagado, delega al legacy.
    var legacyOpenDetalle = window.openDetalle;
    window.openDetalle = function (oppId, opts) {
        if (takeoverActive()) return open(oppId, opts);
        if (typeof legacyOpenDetalle === 'function') return legacyOpenDetalle(oppId);
    };
    var legacyOpenCotizador = window.openCotizador;
    window.openCotizador = function (oppId) {
        if (takeoverActive()) return openCotizadorV2(oppId);
        if (typeof legacyOpenCotizador === 'function') return legacyOpenCotizador(oppId);
    };
    var legacyOpenEditCot = window.openEditCotizacion;
    window.openEditCotizacion = function (cotId) {
        if (takeoverActive()) return openEditCotizacionV2(cotId);
        if (typeof legacyOpenEditCot === 'function') return legacyOpenEditCot(cotId);
    };

    if (!window._oppV2Wired) {
        window._oppV2Wired = true;
        window.crmReady(wireBus);
    }
})();
