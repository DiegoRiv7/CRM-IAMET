/* ═══════════════════════════════════════════════════════════════════════
 * prospecto_responsable_v2.js — CÓDIGO NUEVO (desde 2026-12-02)
 *
 * Cambiar el vendedor de un prospecto desde su widget (clic en el nombre),
 * como el responsable de una oportunidad. Solo supervisores y
 * administradores: la bandera llega en el detalle y el servidor la revalida.
 * Lo engancha renderStakeholders (crm_prospeccion.js). Trae sus propios
 * estilos porque el prospecto también vive en un iframe
 * (widget_prospecto_page.html) que no carga el CSS de oportunidades.
 * ═══════════════════════════════════════════════════════════════════════ */
(function () {
    'use strict';
    if (window.prospectoResponsableWire) return;

    var CSS =
        '.prv-ov{position:fixed;inset:0;z-index:10600;background:rgba(15,23,42,.42);display:flex;align-items:center;justify-content:center;padding:16px}' +
        '.prv-card{width:420px;max-width:100%;max-height:80vh;background:#fff;color:#111827;border-radius:16px;box-shadow:0 24px 70px rgba(0,0,0,.3);display:flex;flex-direction:column;overflow:hidden;font-family:inherit}' +
        '.prv-head{display:flex;align-items:center;gap:10px;padding:16px 18px 10px}' +
        '.prv-head h3{flex:1;margin:0;font-size:1rem;font-weight:700;color:#111827}' +
        '.prv-x{border:none;background:#F3F4F6;color:#4B5563;width:30px;height:30px;border-radius:50%;font-size:1.1rem;cursor:pointer}' +
        '.prv-inp{margin:0 18px 10px;padding:10px 13px;border:1px solid #D1D5DB;border-radius:10px;font:inherit;font-size:.9rem;color:#111827;background:#fff;outline:none}' +
        '.prv-inp:focus{border-color:#0052D4}' +
        '.prv-lista{overflow-y:auto;padding:0 10px 12px;min-height:120px}' +
        '.prv-it{width:100%;text-align:left;border:none;background:none;color:#111827;font:inherit;font-size:.9rem;padding:10px;border-radius:10px;cursor:pointer;display:flex;justify-content:space-between;gap:10px}' +
        '.prv-it:hover:not(:disabled),.prv-it:focus-visible{background:#EEF3FC}' +
        '.prv-it:disabled{opacity:.55;cursor:default}' +
        '.prv-it small{color:#6B7280}' +
        '.prv-msg{padding:24px 10px;text-align:center;color:#6B7280;font-size:.87rem}' +
        '.prv-err{margin:0 18px 12px;padding:9px 12px;border-radius:9px;background:#FFF1F0;color:#B91C1C;font-size:.83rem}';

    function csrf() {
        var inp = document.querySelector('[name=csrfmiddlewaretoken]');
        if (inp && inp.value) return inp.value;
        var m = document.cookie.match(/csrftoken=([^;]+)/);
        return m ? m[1] : '';
    }
    function nodo(tag, cls, txt) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (txt != null) e.textContent = txt;
        return e;
    }
    function leer(r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
            if (!r.ok || !d.ok) throw new Error(d.error || 'No se pudo completar. Inténtalo de nuevo.');
            return d.data;
        });
    }

    function abrir(data, alCambiar) {
        if (!document.getElementById('prvCss')) {
            var st = nodo('style', '', CSS);
            st.id = 'prvCss';
            document.head.appendChild(st);
        }
        var url = '/app/api/v2/prospecto/' + data.id + '/responsable/';
        var ov = nodo('div', 'prv-ov'), card = nodo('div', 'prv-card'), head = nodo('div', 'prv-head');
        var x = nodo('button', 'prv-x', '×'), inp = nodo('input', 'prv-inp'), lista = nodo('div', 'prv-lista');
        var err = nodo('div', 'prv-err');
        var req = 0, timer = null, guardando = false;
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-label', 'Cambiar el vendedor');
        x.type = 'button'; x.title = 'Cerrar';
        inp.type = 'text'; inp.placeholder = 'Buscar usuario…';
        err.style.display = 'none';
        head.appendChild(nodo('h3', '', 'Cambiar el vendedor'));
        head.appendChild(x);
        [head, inp, err, lista].forEach(function (n) { card.appendChild(n); });
        ov.appendChild(card);
        document.body.appendChild(ov);

        function cerrar() {
            clearTimeout(timer);
            window.removeEventListener('keydown', tecla, true);
            ov.remove();
        }
        // En captura: Escape cierra este cuadro y no el prospecto de abajo.
        function tecla(ev) {
            if (ev.key !== 'Escape') return;
            ev.preventDefault(); ev.stopImmediatePropagation();
            if (!guardando) cerrar();
        }
        window.addEventListener('keydown', tecla, true);
        x.onclick = function () { if (!guardando) cerrar(); };
        ov.addEventListener('click', function (ev) { if (ev.target === ov && !guardando) cerrar(); });

        function mostrarError(t) { err.textContent = t; err.style.display = t ? '' : 'none'; }

        function elegir(u) {
            if (guardando) return;
            guardando = true;
            mostrarError('');
            lista.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
            fetch(url, {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf() },
                body: JSON.stringify({ usuario_id: u.id })
            }).then(leer).then(function (d) {
                ['usuario', 'usuario_id', 'es_mio', 'asignado_por', 'asignado_por_id'].forEach(function (k) { data[k] = d[k]; });
                cerrar();
                // Si mientras tanto se abrió otro prospecto, no se repinta encima.
                if (window._currentProspectoId === data.id) alCambiar(data);
                if (typeof window.showToast === 'function') window.showToast('Vendedor cambiado a ' + d.usuario, 'success');
                if (typeof window.recargarProspectosKanban === 'function') window.recargarProspectosKanban();
            }).catch(function (e) {
                guardando = false;
                mostrarError(e.message);
                lista.querySelectorAll('button').forEach(function (b) { b.disabled = b.dataset.actual === '1'; });
            });
        }

        function buscar() {
            var mio = ++req;
            fetch(url + '?q=' + encodeURIComponent(inp.value.trim()), { credentials: 'same-origin' })
                .then(leer).then(function (d) {
                    if (mio !== req || guardando) return;
                    lista.textContent = '';
                    if (!d.usuarios.length) { lista.appendChild(nodo('div', 'prv-msg', 'Sin resultados.')); return; }
                    d.usuarios.forEach(function (u) {
                        var b = nodo('button', 'prv-it');
                        b.type = 'button';
                        b.appendChild(nodo('span', '', u.nombre));
                        if (u.actual) { b.appendChild(nodo('small', '', 'Actual')); b.disabled = true; b.dataset.actual = '1'; }
                        b.onclick = function () { elegir(u); };
                        lista.appendChild(b);
                    });
                }).catch(function (e) {
                    if (mio !== req) return;
                    lista.textContent = '';
                    lista.appendChild(nodo('div', 'prv-msg', e.message));
                });
        }
        inp.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(buscar, 220); });
        lista.appendChild(nodo('div', 'prv-msg', 'Cargando…'));
        inp.focus();
        buscar();
    }

    window.prospectoResponsableWire = function (el, data, alCambiar) {
        var puede = !!data.puede_reasignar;
        el.style.cursor = puede ? 'pointer' : '';
        el.style.textDecoration = puede ? 'underline dotted' : '';
        el.title = puede ? 'Cambiar el vendedor' : '';
        el.onclick = puede ? function () { abrir(data, alCambiar); } : null;
    };
})();
