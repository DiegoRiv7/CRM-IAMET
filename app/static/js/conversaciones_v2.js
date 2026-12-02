/* ═══════════════════════════════════════════════════════════════════════
 * conversaciones_v2.js — CÓDIGO NUEVO (desde 2026-12-02)
 *
 * Sección Conversaciones (?tab=conversaciones): mensajería que junta las
 * conversaciones de las oportunidades donde el usuario está involucrado.
 * NO guarda nada propio: la lista sale de /app/api/v2/conversaciones/ y el
 * chat es el mismo /app/api/oportunidad/<id>/chat/ del widget de oportunidad,
 * así que lo escrito aquí aparece allá y al revés.
 *
 * Va SIN data-turbo-eval="false" a propósito: una pestaña abierta antes de
 * que existiera este archivo lo recibe por Turbo y debe evaluarlo. El guard
 * de abajo evita el doble wireado en las siguientes navegaciones.
 * ═══════════════════════════════════════════════════════════════════════ */
(function () {
    'use strict';
    if (window._conversacionesWired) return;
    window._conversacionesWired = true;

    var PAGINA = 30;
    var POLL_MS = 20000;
    var MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    var MESES_LARGO = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
        'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

    var st = nuevoEstado();
    var pollTimer = null;
    var buscaTimer = null;

    function nuevoEstado() {
        return {
            q: '', items: [], hayMas: false, firma: '', reqLista: 0,
            opp: null, fechaChat: null, msgs: [], firmaChat: '', reqChat: 0,
            replyTo: null, pend: [], enviando: false
        };
    }

    function $(id) { return document.getElementById(id); }
    function esc(t) {
        return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function csrf() {
        var inp = document.querySelector('[name=csrfmiddlewaretoken]');
        if (inp && inp.value) return inp.value;
        var m = document.cookie.match(/csrftoken=([^;]+)/);
        return m ? m[1] : '';
    }
    function aviso(t) {
        if (typeof window.toast === 'function') window.toast(t, 'error');
        else console.error('[conversaciones]', t);
    }
    function json(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }
    function cuando(iso) {
        if (!iso) return '';
        var d = new Date(iso), hoy = new Date();
        var dia = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        var base = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
        var dif = Math.round((base - dia) / 86400000);
        if (dif <= 0) return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        if (dif === 1) return 'Ayer';
        var txt = d.getDate() + ' ' + MESES[d.getMonth()];
        return d.getFullYear() === hoy.getFullYear() ? txt : txt + ' ' + d.getFullYear();
    }
    function iniciales(n) {
        return (n || '?').trim().split(/\s+/).slice(0, 2).map(function (p) { return p.charAt(0); }).join('').toUpperCase();
    }

    /* ── Lista ─────────────────────────────────────────────────────── */

    function cargarLista(opts) {
        opts = opts || {};
        if (!$('convSection')) return Promise.resolve();
        var req = ++st.reqLista;
        var offset = opts.mas ? st.items.length : 0;
        // Al refrescar se pide lo ya cargado, para no encoger la lista.
        var limite = opts.mas ? PAGINA : Math.max(PAGINA, Math.min(st.items.length, 200));
        return fetch('/app/api/v2/conversaciones/?offset=' + offset + '&limite=' + limite +
            '&q=' + encodeURIComponent(st.q), { credentials: 'same-origin' })
            .then(json)
            .then(function (r) {
                if (req !== st.reqLista || !$('convSection')) return;
                var nuevos = r.data.items;
                st.items = opts.mas ? st.items.concat(nuevos) : nuevos;
                st.hayMas = r.data.hay_mas;
                pintarLista();
                // Llegó algo nuevo al chat abierto → releerlo.
                var act = itemDe(st.opp);
                if (act && act.fecha && st.fechaChat !== act.fecha) {
                    st.fechaChat = act.fecha;
                    cargarChat(false);
                }
            })
            .catch(function (e) {
                if (req !== st.reqLista) return;
                console.error('[conversaciones] lista:', e);
                if (!st.items.length && $('convLista')) {
                    $('convLista').innerHTML = '<div class="cvz-vacio">No se pudieron cargar las conversaciones.</div>';
                }
            });
    }

    function itemDe(id) {
        for (var i = 0; i < st.items.length; i++) if (st.items[i].opp_id === id) return st.items[i];
        return null;
    }

    function pintarLista() {
        var lista = $('convLista');
        if (!lista) return;
        var firma = JSON.stringify([st.items, st.hayMas, st.opp, st.q]);
        if (firma === st.firma) return;
        st.firma = firma;
        if (!st.items.length) {
            lista.innerHTML = '<div class="cvz-vacio">' + (st.q
                ? 'Ninguna oportunidad tuya coincide con “' + esc(st.q) + '”.'
                : 'Aquí aparecerán las conversaciones de tus oportunidades.') + '</div>';
            return;
        }
        lista.innerHTML = st.items.map(function (it) {
            var u = it.ultimo;
            var prev = !u ? '<i>Sin mensajes todavía</i>'
                : (u.tipo === 'correo' ? 'Correo: ' : (u.es_mio ? 'Tú: ' : (u.autor ? esc(u.autor.split(' ')[0]) + ': ' : ''))) + esc(u.texto);
            return '<button type="button" class="cvz-item' + (it.opp_id === st.opp ? ' is-active' : '') +
                '" data-opp="' + it.opp_id + '">' +
                '<span class="cvz-av">' + esc(iniciales(it.cliente || it.nombre)) + '</span>' +
                '<span class="cvz-item-b"><span class="cvz-item-h"><b title="' + esc(it.nombre) + '">' + esc(it.nombre) + '</b>' +
                '<time>' + esc(cuando(it.fecha)) + '</time></span>' +
                (it.cliente ? '<span class="cvz-cli">' + esc(it.cliente) + '</span>' : '') +
                '<span class="cvz-prev">' + prev + '</span></span></button>';
        }).join('') + (st.hayMas ? '<button type="button" class="cvz-mas" data-conv="mas">Ver más</button>' : '');
    }

    /* ── Chat ──────────────────────────────────────────────────────── */

    function abrir(oppId) {
        var it = itemDe(oppId);
        if (!it) return;
        if (st.enviando) return;   // no cambiar de chat con un envío a medias
        st.opp = oppId;
        st.fechaChat = it.fecha;
        st.msgs = [];
        st.firmaChat = '';
        st.replyTo = null;
        st.pend = [];
        $('convSection').classList.add('con-chat');
        $('convChat').hidden = false;
        $('convNada').hidden = true;
        $('convTitulo').textContent = it.nombre;
        $('convCliente').textContent = it.cliente || '';
        $('convInput').value = '';
        $('convFeed').innerHTML = '<div class="cvz-vacio">Cargando…</div>';
        pintarReply();
        pintarPend();
        pintarLista();
        cargarChat(true);
    }

    function cargarChat(alFondo) {
        var oppId = st.opp, req = ++st.reqChat;
        if (!oppId) return Promise.resolve();
        return fetch('/app/api/oportunidad/' + oppId + '/chat/', { credentials: 'same-origin' })
            .then(json)
            .then(function (d) {
                if (req !== st.reqChat || oppId !== st.opp || !$('convFeed')) return;
                // La bitácora importada de Bitrix no es conversación (igual
                // que el filtro "Todo" del widget de oportunidad).
                st.msgs = (d.mensajes || []).filter(function (m) { return !m.es_bitrix && !m.bitrix_tipo; });
                pintarChat(alFondo);
            })
            .catch(function (e) {
                if (req !== st.reqChat || oppId !== st.opp) return;
                console.error('[conversaciones] chat:', e);
                if (!st.msgs.length && $('convFeed')) {
                    $('convFeed').innerHTML = '<div class="cvz-vacio">No se pudo cargar la conversación.</div>';
                }
            });
    }

    function diaDe(f) {
        var m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(f || '');
        return m ? parseInt(m[1], 10) + ' de ' + MESES_LARGO[parseInt(m[2], 10) - 1] + ' de ' + m[3] : '';
    }
    function horaDe(f) {
        var m = /(\d{2}:\d{2})$/.exec(f || '');
        return m ? m[1] : '';
    }

    function pintarChat(alFondo) {
        var feed = $('convFeed');
        if (!feed) return;
        var firma = JSON.stringify(st.msgs);
        if (firma === st.firmaChat) return;
        st.firmaChat = firma;
        // Si estaba leyendo mensajes viejos, un mensaje nuevo no lo mueve.
        var abajo = alFondo || (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80);
        if (!st.msgs.length) {
            feed.innerHTML = '<div class="cvz-vacio">Sin mensajes todavía. Escribe el primero.</div>';
            return;
        }
        var prev = null;
        feed.innerHTML = '<div class="cvz-feed-in">' + st.msgs.map(function (m) {
            var h = '', dia = diaDe(m.fecha);
            if (dia && dia !== prev) { h += '<div class="cvz-dia"><span>' + esc(dia) + '</span></div>'; prev = dia; }
            if (m.tipo === 'correo') {
                var env = (m.direccion || '').toUpperCase() === 'SENT';
                return h + '<button type="button" class="cvz-correo" data-correo="' + m.id + '">' +
                    '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><polyline points="3 7 12 13 21 7"/></svg>' +
                    '<span><b>' + esc(m.remitente_nombre || (env ? 'Enviado' : 'Recibido')) + '</b> · Correo ' + (env ? 'enviado' : 'recibido') + ' · ' + esc(horaDe(m.fecha)) +
                    '<em>' + esc(m.asunto || '(sin asunto)') + '</em></span></button>';
            }
            var cita = m.reply_to ? '<div class="cvz-cita"><b>' + esc(m.reply_to.nombre) + '</b>' +
                esc(m.reply_to.texto || (m.reply_to.tiene_imagen ? 'Archivo adjunto' : '')) + '</div>' : '';
            var adj = '';
            if (m.imagen_url) {
                adj = /\.(png|jpe?g|gif|webp|bmp)$/i.test(m.imagen_nombre || '')
                    ? '<a class="cvz-img" href="' + esc(m.imagen_url) + '" target="_blank" rel="noopener"><img src="' + esc(m.imagen_url) + '" alt="' + esc(m.imagen_nombre) + '" loading="lazy"></a>'
                    : '<a class="cvz-file" href="' + esc(m.imagen_url) + '" target="_blank" rel="noopener">📎 ' + esc(m.imagen_nombre || 'Archivo adjunto') + '</a>';
            }
            return h + '<div class="cvz-msg' + (m.es_mio ? ' mio' : '') + '">' +
                (m.es_mio ? '' : '<span class="cvz-av sm" title="' + esc(m.nombre) + '">' + esc(m.iniciales) + '</span>') +
                '<div class="cvz-msg-b">' + (m.es_mio ? '' : '<span class="cvz-autor">' + esc(m.nombre) + '</span>') +
                '<div class="cvz-burbuja">' + cita + adj + (m.texto ? '<span class="cvz-txt">' + esc(m.texto) + '</span>' : '') + '</div>' +
                '<span class="cvz-meta">' + esc(horaDe(m.fecha)) + (m.editado ? ' · editado' : '') +
                ' <button type="button" data-responder="' + m.id + '">Responder</button></span></div></div>';
        }).join('') + '</div>';
        if (abajo) {
            feed.scrollTop = feed.scrollHeight;
            // Las imágenes crecen al cargar y empujan el fondo.
            feed.querySelectorAll('img').forEach(function (im) {
                im.addEventListener('load', function () {
                    if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 500) feed.scrollTop = feed.scrollHeight;
                }, { once: true });
            });
        }
    }

    function pintarReply() {
        var b = $('convReply');
        if (!b) return;
        b.hidden = !st.replyTo;
        b.innerHTML = st.replyTo ? '<span>Respondiendo a <b>' + esc(st.replyTo.nombre) + '</b>: ' +
            esc((st.replyTo.texto || 'Archivo adjunto').slice(0, 80)) + '</span>' +
            '<button type="button" data-conv="no-responder" title="Cancelar respuesta">&times;</button>' : '';
    }

    function pintarPend() {
        var b = $('convPend');
        if (!b) return;
        b.hidden = !st.pend.length;
        b.innerHTML = st.pend.map(function (f, i) {
            return '<span class="cvz-chip">📎 ' + esc(f.name || 'archivo') +
                '<button type="button" data-quitar="' + i + '" title="Quitar">&times;</button></span>';
        }).join('');
    }

    function enviar() {
        var input = $('convInput');
        if (!input || !st.opp || st.enviando) return;
        var texto = input.value.trim(), files = st.pend.slice(), reply = st.replyTo, oppId = st.opp;
        if (!texto && !files.length) return;
        st.enviando = true;
        $('convEnviar').disabled = true;

        // Un mensaje por archivo, en serie; el texto viaja con el primero.
        var lote = files.length ? files.slice() : [null];
        var cadena = Promise.resolve();
        lote.forEach(function (f, i) {
            cadena = cadena.then(function () {
                var fd = new FormData();
                if (i === 0 && texto) fd.append('texto', texto);
                if (i === 0 && reply) fd.append('reply_to_id', reply.id);
                if (f) fd.append('imagen', f);
                return fetch('/app/api/oportunidad/' + oppId + '/chat/', {
                    method: 'POST', body: fd, credentials: 'same-origin', headers: { 'X-CSRFToken': csrf() }
                }).then(json).then(function (d) {
                    if (!d.success) throw new Error(d.error || 'sin éxito');
                    // Lo ya enviado se quita en el momento: si el siguiente
                    // archivo falla, reintentar no lo duplica.
                    if (i === 0) { if (input.value.trim() === texto) input.value = ''; st.replyTo = null; pintarReply(); }
                    if (f) { st.pend.shift(); pintarPend(); }
                });
            });
        });
        cadena.catch(function (e) {
            console.error('[conversaciones] enviar:', e);
            aviso('No se pudo enviar el mensaje. Inténtalo de nuevo.');
        }).then(function () {
            st.enviando = false;
            if ($('convEnviar')) $('convEnviar').disabled = false;
            if ($('convInput')) $('convInput').focus();
            return cargarChat(true);
        }).then(function () { return cargarLista(); });
    }

    /* ── Wireado ───────────────────────────────────────────────────── */

    document.addEventListener('click', function (ev) {
        if (!$('convSection') || !ev.target.closest) return;
        // Compras (rol administrador) cambia de vista sin navegar: aquí se
        // encimaría con esta sección, que es una página.
        var compras = ev.target.closest('#btnCompras');
        if (compras) {
            ev.preventDefault(); ev.stopPropagation();
            try { localStorage.setItem('crmView', 'compras'); } catch (e) { /* sin storage */ }
            window.location.href = '/app/home/';
            return;
        }
        if (!ev.target.closest('#convSection')) return;
        var t = ev.target.closest('[data-opp],[data-conv],[data-correo],[data-responder],[data-quitar]');
        if (!t) return;
        if (t.hasAttribute('data-opp')) abrir(parseInt(t.getAttribute('data-opp'), 10));
        else if (t.hasAttribute('data-correo')) {
            if (typeof window.woCorreoVerDetalle === 'function') window.woCorreoVerDetalle(parseInt(t.getAttribute('data-correo'), 10));
        } else if (t.hasAttribute('data-responder')) {
            var id = parseInt(t.getAttribute('data-responder'), 10);
            st.replyTo = st.msgs.filter(function (m) { return m.id === id && m.tipo !== 'correo'; })[0] || null;
            pintarReply();
            $('convInput').focus();
        } else if (t.hasAttribute('data-quitar')) {
            if (st.enviando) return;
            st.pend.splice(parseInt(t.getAttribute('data-quitar'), 10), 1);
            pintarPend();
        } else switch (t.getAttribute('data-conv')) {
            case 'mas': cargarLista({ mas: true }); break;
            case 'enviar': enviar(); break;
            case 'adjuntar': $('convFile').click(); break;
            case 'no-responder': st.replyTo = null; pintarReply(); break;
            case 'abrir-opp': if (typeof window.openDetalle === 'function') window.openDetalle(st.opp); break;
            case 'volver':
                if (st.enviando) break;
                $('convSection').classList.remove('con-chat');
                st.opp = null;
                $('convChat').hidden = true;
                $('convNada').hidden = false;
                pintarLista();
                break;
            case 'lupa': $('convBuscar').focus(); break;
            case 'limpiar': $('convBuscar').value = ''; buscar(''); $('convBuscar').focus(); break;
        }
    }, true);

    function buscar(q) {
        st.q = q.trim();
        $('convLimpiar').hidden = !q;
        st.items = [];
        cargarLista();
    }

    function encolar(files) {
        st.pend = st.pend.concat(Array.prototype.slice.call(files || []));
        pintarPend();
    }

    document.addEventListener('input', function (ev) {
        if (ev.target.id !== 'convBuscar') return;
        clearTimeout(buscaTimer);
        var v = ev.target.value;
        buscaTimer = setTimeout(function () { if ($('convBuscar')) buscar(v); }, 250);
    });
    document.addEventListener('change', function (ev) {
        if (ev.target.id !== 'convFile') return;
        encolar(ev.target.files);
        ev.target.value = '';
        $('convInput').focus();
    });
    document.addEventListener('keydown', function (ev) {
        // isComposing: no enviar a media composición de acentos/IME.
        if (ev.target.id === 'convInput' && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            enviar();
        }
    });
    document.addEventListener('paste', function (ev) {
        if (ev.target.id !== 'convInput' || !ev.clipboardData) return;
        if (ev.clipboardData.files && ev.clipboardData.files.length) {
            ev.preventDefault();
            encolar(ev.clipboardData.files);
        }
    });
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden && $('convSection')) cargarLista();
    });

    function tick() {
        // Sin la sección en pantalla no hay nada que refrescar: se apaga solo.
        if (!$('convSection')) { clearInterval(pollTimer); pollTimer = null; return; }
        if (document.hidden || st.enviando) return;
        cargarLista();
        // Chat abierto que no está en la lista cargada (p. ej. tras buscar).
        if (st.opp && !itemDe(st.opp)) cargarChat(false);
    }

    window.crmReady(function () {
        if (!$('convSection')) return;
        st = nuevoEstado();
        cargarLista();
        if (!pollTimer) pollTimer = setInterval(tick, POLL_MS);
    });

    // Cambios hechos en el widget de la oportunidad (mismo navegador).
    if (window.crmDataBus) {
        var busTimer = null;
        window.crmDataBus.on('oportunidad', function () {
            if (!$('convSection') || st.enviando) return;
            clearTimeout(busTimer);
            busTimer = setTimeout(function () { cargarLista(); if (st.opp) cargarChat(false); }, 600);
        });
    }
})();
