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
import logging

from django.contrib.auth.decorators import login_required
from django.db import transaction
from django.http import JsonResponse
from django.shortcuts import get_object_or_404
from django.views.decorators.http import require_POST

from app.models import MensajeOportunidad, TareaOportunidad, TareaOportunidadHistorial
from app.views_grupos import comparten_grupo
from app.views_utils import crear_notificacion, is_supervisor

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
