"""
crm_v2.py — Vistas NUEVAS del módulo CRM (oportunidades, cotizaciones,
clientes, dashboard).

Aquí va TODA vista nueva relacionada con el CRM. NO modificar
views_crm.py (6,488 líneas) — está marcado como LEGACY por la política
Boy Scout Rule (ver ESTRUCTURA.md).

Cuándo escribir aquí:
    - Nuevo endpoint API para oportunidades, cotizaciones o clientes
    - Cambios en endpoints que ameriten reescribir lógica entera
    - Reportes nuevos
    - Endpoints versionados (/api/v2/...)

Cuándo escribir en views_crm.py (legacy):
    - Solo bug crítico de producción

Convenciones obligatorias:
    - @login_required en endpoints autenticados
    - try/except con logger.exception(...), nunca `pass`
    - Importar helpers desde views_utils, no duplicar
    - Devolver JsonResponse({'ok': True/False, 'data': ..., 'error': ...})
"""
import json
import logging

from django.contrib.auth.decorators import login_required
from django.contrib.auth.models import User
from django.db import transaction
from django.db.models import Max, OuterRef, Q, Subquery
from django.db.models.functions import Coalesce
from django.http import JsonResponse
from django.shortcuts import get_object_or_404
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from app.models import (
    Actividad, MailCorreo, MensajeOportunidad, Notificacion,
    OportunidadAccesoBloqueado, Prospecto, Tarea, TareaOportunidad,
    TareaOportunidadHistorial, TodoItem,
)
from app.views_grupos import comparten_grupo, registrar_accion_grupo
from app.views_utils import crear_notificacion, is_administrador, is_supervisor

logger = logging.getLogger(__name__)

# Mismas opciones que el <select> del diálogo de Resultado.
_ESTATUS_RESULTADO = {
    'exitosa': 'Exitosa',
    'sin_exito': 'Sin éxito',
    'seguimiento': 'Requiere seguimiento',
    'reagendar': 'Reagendar',
    'cancelada': 'Cancelada',
}


@login_required
@require_POST
def api_tarea_opp_completar(request, tarea_id):
    """Completa una actividad de oportunidad SIN evento de calendario ligado,
    dejando constancia en la Conversación.

    Las que sí tienen evento se completan por `actividad_detail` (PATCH), que
    ya exige resultado. Consume multipart: `resultado`, `resultado_estatus` y
    `archivos` (varios). Cierre y mensajes van en una transacción: si la
    constancia no se puede guardar, la actividad NO queda completada.
    """
    tarea = get_object_or_404(
        TareaOportunidad.objects.select_related('creado_por', 'responsable'), pk=tarea_id)
    user = request.user

    # Mismo permiso que api_tarea_oportunidad_detail (PUT).
    if tarea.creado_por != user and tarea.responsable != user and not is_supervisor(user):
        involucrados = [u for u in (tarea.responsable, tarea.creado_por) if u]
        if not any(comparten_grupo(user, u) for u in involucrados):
            return JsonResponse({'ok': False, 'error': 'Sin permiso'}, status=403)

    resultado = (request.POST.get('resultado') or '').strip()
    estatus = _ESTATUS_RESULTADO.get(request.POST.get('resultado_estatus') or '', '')
    archivos = request.FILES.getlist('archivos')
    if not resultado and not archivos:
        return JsonResponse({'ok': False, 'error': (
            'Para completarla hay que dejar constancia: '
            'escribe el resultado o adjunta un archivo.')}, status=400)

    try:
        with transaction.atomic():
            # Candado: un doble clic no debe publicar el resultado dos veces.
            tarea = TareaOportunidad.objects.select_for_update().get(pk=tarea_id)
            if tarea.actividad_calendario_id:
                return JsonResponse({'ok': False, 'error': (
                    'Esta actividad ya tiene evento en el calendario; '
                    'vuelve a abrirla para completarla.')}, status=409)
            if tarea.estado == 'completada':
                return JsonResponse(
                    {'ok': False, 'error': 'Esta actividad ya estaba completada.'}, status=409)

            anterior = tarea.estado
            tarea.estado = 'completada'
            tarea.save(update_fields=['estado'])
            TareaOportunidadHistorial.objects.create(
                tarea=tarea, autor=user, tipo='cerrada',
                valor_anterior=anterior, valor_nuevo='completada')

            texto = 'Actividad completada: ' + tarea.titulo
            if estatus:
                texto += f' ({estatus})'
            if resultado:
                texto += ' — ' + resultado
            # Cada mensaje admite un solo adjunto: el primero va con el texto
            # y los demás en mensajes seguidos, para no perder ninguno.
            MensajeOportunidad.objects.create(
                oportunidad_id=tarea.oportunidad_id, usuario=user, texto=texto,
                imagen=archivos[0] if archivos else None)
            for archivo in archivos[1:]:
                MensajeOportunidad.objects.create(
                    oportunidad_id=tarea.oportunidad_id, usuario=user, imagen=archivo)
    except Exception:
        logger.exception('api_tarea_opp_completar')
        return JsonResponse(
            {'ok': False, 'error': 'No se pudo completar la actividad.'}, status=500)

    # Igual que al escribir en la Conversación: avisar al dueño de la oportunidad.
    opp = tarea.oportunidad
    if opp.usuario and opp.usuario != user:
        crear_notificacion(
            usuario_destinatario=opp.usuario,
            tipo='oportunidad_mensaje',
            titulo=f'Mensaje en: {opp.oportunidad}',
            mensaje=f'{user.get_full_name() or user.username}: {texto[:100]}',
            oportunidad=opp,
            usuario_remitente=user,
        )

    return JsonResponse({'ok': True, 'data': {'oportunidad_id': tarea.oportunidad_id}})


def _oportunidades_involucradas(user):
    """Ids de las oportunidades donde participa `user`: es el dueño, escribió
    en la conversación, le avisaron de un mensaje (dueño o mención), o está en
    alguna actividad o tarea ligada. Sin las que le bloquearon. Los
    supervisores ven todas."""
    if user.is_superuser or is_supervisor(user):
        return set(TodoItem.objects.values_list('id', flat=True))
    ids = set(TodoItem.objects.filter(usuario=user).values_list('id', flat=True))
    # Las etiquetas internas ([ACT…], [mail:…]) también cuentan: las escribió
    # él al trabajar la oportunidad.
    ids.update(MensajeOportunidad.objects.filter(usuario=user)
               .values_list('oportunidad_id', flat=True).distinct())
    ids.update(Notificacion.objects.filter(usuario_destinatario=user, tipo='oportunidad_mensaje')
               .values_list('oportunidad_id', flat=True).distinct())
    ids.update(TareaOportunidad.objects.filter(
        Q(creado_por=user) | Q(responsable=user) | Q(participantes=user) | Q(observadores=user)
    ).values_list('oportunidad_id', flat=True).distinct())
    ids.update(Tarea.objects.filter(oportunidad__isnull=False).filter(
        Q(creado_por=user) | Q(asignado_a=user) | Q(participantes=user) | Q(observadores=user)
    ).values_list('oportunidad_id', flat=True).distinct())
    ids.update(Actividad.objects.filter(oportunidad__isnull=False).filter(
        Q(creado_por=user) | Q(participantes=user)
    ).values_list('oportunidad_id', flat=True).distinct())
    ids.discard(None)
    # Misma regla que puede_ver_oportunidad: a quien puede bloquear no le aplica.
    if not is_administrador(user):
        ids.difference_update(OportunidadAccesoBloqueado.objects.filter(usuario=user)
                              .values_list('oportunidad_id', flat=True))
    return ids


def _mensajes_visibles():
    """Lo que la ventana de oportunidad muestra como conversación: sin las
    marcas internas ni la bitácora importada de Bitrix."""
    return (MensajeOportunidad.objects
            .exclude(texto__startswith='[mail:')
            .exclude(texto__startswith='[ACT')
            .exclude(texto__startswith='[BITRIX_'))


@login_required
@require_GET
def api_conversaciones(request):
    """Conversaciones de las oportunidades del usuario, la más reciente arriba.

    GET: `q` (nombre de la oportunidad), `offset`, `limite`. Sin `q` solo salen
    las que ya tienen mensajes o correos; con `q` también las vacías, para
    poder empezar el chat. Lo consume conversaciones_v2.js.
    """
    try:
        q = (request.GET.get('q') or '').strip()
        try:
            offset = max(0, int(request.GET.get('offset') or 0))
            limite = max(1, min(int(request.GET.get('limite') or 30), 200))
        except ValueError:
            return JsonResponse({'ok': False, 'error': 'Parámetros inválidos'}, status=400)

        opps = TodoItem.objects.filter(id__in=_oportunidades_involucradas(request.user))
        if q:
            opps = opps.filter(oportunidad__icontains=q)
        ids = list(opps.values_list('id', flat=True))

        # Última fecha por oportunidad: mensajes y correos, lo que sea más nuevo.
        fechas = dict(_mensajes_visibles().filter(oportunidad_id__in=ids)
                      .order_by().values_list('oportunidad_id').annotate(f=Max('fecha')))
        # fecha_envio puede faltar; el chat cae a fecha_creacion y aquí igual.
        correos = (MailCorreo.objects.filter(oportunidad_id__in=ids).order_by()
                   .values_list('oportunidad_id').annotate(f=Max(Coalesce('fecha_envio', 'fecha_creacion'))))
        for oid, f in correos:
            if f and (oid not in fechas or f > fechas[oid]):
                fechas[oid] = f

        orden = sorted(fechas, key=lambda i: (fechas[i], i), reverse=True)
        if q:
            orden += sorted((i for i in ids if i not in fechas), reverse=True)
        pagina = orden[offset:offset + limite]

        ult_msg = (_mensajes_visibles().filter(oportunidad=OuterRef('pk'))
                   .order_by('-fecha', '-id').values('id')[:1])
        ult_mail = (MailCorreo.objects.filter(oportunidad=OuterRef('pk'))
                    .annotate(f=Coalesce('fecha_envio', 'fecha_creacion'))
                    .order_by('-f', '-id').values('id')[:1])
        filas = {o.id: o for o in TodoItem.objects.filter(id__in=pagina)
                 .select_related('cliente')
                 .annotate(ult_msg=Subquery(ult_msg), ult_mail=Subquery(ult_mail))}
        msgs = {m.id: m for m in MensajeOportunidad.objects.filter(
            id__in=[o.ult_msg for o in filas.values() if o.ult_msg]).select_related('usuario')}
        mails = {m.id: m for m in MailCorreo.objects.filter(
            id__in=[o.ult_mail for o in filas.values() if o.ult_mail])
            .only('id', 'asunto', 'remitente_nombre', 'fecha_envio', 'fecha_creacion')}

        items = []
        for oid in pagina:
            o = filas.get(oid)
            if not o:
                continue
            m, c = msgs.get(o.ult_msg), mails.get(o.ult_mail)
            f_mail = (c.fecha_envio or c.fecha_creacion) if c else None
            ultimo = None
            if c and f_mail and (not m or f_mail > m.fecha):
                ultimo = {'tipo': 'correo', 'autor': c.remitente_nombre or '',
                          'es_mio': False, 'texto': (c.asunto or '(sin asunto)')[:140]}
            elif m:
                ultimo = {
                    'tipo': 'nota',
                    'autor': (m.usuario.get_full_name() or m.usuario.username) if m.usuario else '',
                    'es_mio': m.usuario_id == request.user.id,
                    'texto': ' '.join((m.texto or '').split())[:140] or 'Archivo adjunto',
                }
            items.append({
                'opp_id': o.id,
                'nombre': o.oportunidad,
                'cliente': o.cliente.nombre_empresa if o.cliente_id else '',
                'fecha': fechas[oid].isoformat() if oid in fechas else None,
                'ultimo': ultimo,
            })
        return JsonResponse({'ok': True, 'data': {
            'items': items, 'hay_mas': offset + limite < len(orden)}})
    except Exception:
        logger.exception('api_conversaciones')
        return JsonResponse({'ok': False, 'error': 'No se pudieron cargar las conversaciones.'}, status=500)


@login_required
@require_http_methods(['GET', 'POST'])
def api_prospecto_responsable(request, prospecto_id):
    """Cambiar el vendedor de un prospecto. Solo supervisores y administradores.

    GET `?q=`: usuarios activos elegibles. POST `{usuario_id}`: reasigna. Igual
    que al cambiar el responsable de una oportunidad, solo cambia el dueño: las
    actividades y eventos ya creados no se mueven. Lo consume
    prospecto_responsable_v2.js.
    """
    if not (is_supervisor(request.user) or is_administrador(request.user)):
        return JsonResponse(
            {'ok': False, 'error': 'Solo supervisores y administradores pueden cambiar el vendedor.'},
            status=403)
    prospecto = get_object_or_404(Prospecto.objects.select_related('usuario'), pk=prospecto_id)

    if request.method == 'GET':
        q = (request.GET.get('q') or '').strip()
        usuarios = User.objects.filter(is_active=True)
        for palabra in q.split():
            usuarios = usuarios.filter(
                Q(first_name__icontains=palabra) | Q(last_name__icontains=palabra)
                | Q(username__icontains=palabra))
        usuarios = usuarios.order_by('first_name', 'last_name', 'username')[:100]
        return JsonResponse({'ok': True, 'data': {'usuarios': [
            {'id': u.id, 'nombre': u.get_full_name() or u.username,
             'actual': u.id == prospecto.usuario_id}
            for u in usuarios]}})

    try:
        usuario_id = int(json.loads(request.body or '{}').get('usuario_id'))
    except (ValueError, TypeError, AttributeError):
        return JsonResponse({'ok': False, 'error': 'usuario_id requerido'}, status=400)
    nuevo = User.objects.filter(pk=usuario_id, is_active=True).first()
    if not nuevo:
        return JsonResponse({'ok': False, 'error': 'Usuario no encontrado o inactivo'}, status=400)

    nombre_nuevo = nuevo.get_full_name() or nuevo.username
    if nuevo.id != prospecto.usuario_id:
        prospecto.usuario = nuevo
        # "Asignado por" dice quién se lo dio al vendedor ACTUAL; si se lo
        # queda quien lo reasigna, nadie se lo asignó (igual que al crear).
        prospecto.asignado_por = None if nuevo.id == request.user.id else request.user
        prospecto.save(update_fields=['usuario', 'asignado_por', 'fecha_actualizacion'])
        from app.aviso_prospecto import avisar_asignacion
        avisar_asignacion(prospecto, asignador=request.user, request=request)
        # Mismo aviso en el chat de grupo que al editar una oportunidad ajena.
        try:
            actor = request.user.get_full_name() or request.user.username
            registrar_accion_grupo(
                request.user, nuevo, 'editar_prospecto',
                f'{actor} asignó el prospecto "{prospecto.nombre}" a {nombre_nuevo}',
                objeto_tipo='prospecto', objeto_id=prospecto.id,
                objeto_titulo=prospecto.nombre)
        except Exception:
            logger.exception('api_prospecto_responsable: aviso de grupo')

    asig = prospecto.asignado_por
    return JsonResponse({'ok': True, 'data': {
        'usuario': nombre_nuevo,
        'usuario_id': nuevo.id,
        'es_mio': nuevo.id == request.user.id,
        'asignado_por': (asig.get_full_name() or asig.username) if asig else None,
        'asignado_por_id': asig.id if asig else None,
    }})
