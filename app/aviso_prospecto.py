"""Aviso por correo cuando a un vendedor le asignan un prospecto.

Solo a los usuarios listados en la variable de entorno
``AVISO_PROSPECTO_USUARIOS`` (ids separados por coma, p. ej. ``5,12``); sin
ella nadie recibe correo. El correo sale del buzón que quien asigna conectó
en la sección Correo; si no tiene, del buzón del propio destinatario hacia sí
mismo. Sin ninguno de los dos no se manda nada (el aviso de la campana del CRM
no depende de esto).

El envío va en un hilo aparte y después del commit: si el SMTP tarda o falla,
la asignación ya quedó guardada y el usuario no espera.

``CRM_URL_PUBLICA`` (opcional, p. ej. ``https://crm.ejemplo.com``) fija la
dirección del enlace; sin ella se usa la del request que hizo la asignación.
"""
import logging
import os
import threading
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr, formatdate, make_msgid

from django.db import close_old_connections, transaction
from django.utils.html import escape

logger = logging.getLogger(__name__)


def _usuarios_con_aviso():
    ids = set()
    for parte in os.environ.get('AVISO_PROSPECTO_USUARIOS', '').split(','):
        parte = parte.strip()
        if parte.isdigit():
            ids.add(int(parte))
    return ids


def _nombre(u):
    return ((u.get_full_name() or u.username) or '').strip() if u else ''


def _url_base(request):
    base = os.environ.get('CRM_URL_PUBLICA', '').strip()
    if not base and request is not None:
        try:
            base = request.build_absolute_uri('/')
        except Exception:
            base = ''
    return base.rstrip('/')


def avisar_asignacion(prospecto, asignador=None, request=None, origen=''):
    """Programa el correo de "te asignaron un prospecto" si aplica.

    `asignador` es quien lo asignó (None en asignaciones automáticas, como los
    leads del sitio web). Nunca lanza: un fallo solo queda en el log.
    """
    try:
        destino = prospecto.usuario
        if not destino or destino.id not in _usuarios_con_aviso():
            return
        if asignador is not None and asignador.id == destino.id:
            return  # se lo quedó él mismo: nadie se lo asignó
        if not (destino.email or '').strip():
            logger.warning('aviso_prospecto: el usuario %s no tiene correo', destino.id)
            return
        url = f'{_url_base(request)}/app/home/?open_prospecto={prospecto.id}'
        datos = {
            'prospecto_id': prospecto.id,
            'destino_id': destino.id,
            'asignador_id': asignador.id if asignador else None,
            'url': url,
            'origen': origen,
        }
        transaction.on_commit(
            lambda: threading.Thread(target=_enviar, args=(datos,), daemon=True).start())
    except Exception:
        logger.exception('aviso_prospecto: no se pudo programar el aviso')


def _buzon(usuario):
    from .models import MailConexion
    if usuario is None:
        return None
    return (MailConexion.objects.filter(usuario=usuario, activo=True)
            .order_by('-fecha_actualizacion').first())


def _enviar(datos):
    close_old_connections()
    try:
        from django.contrib.auth.models import User
        from .models import Prospecto
        from .views_mail import _get_smtp

        p = (Prospecto.objects.select_related('cliente', 'contacto', 'usuario')
             .filter(pk=datos['prospecto_id']).first())
        destino = User.objects.filter(pk=datos['destino_id']).first()
        if not p or not destino or p.usuario_id != destino.id:
            return  # lo reasignaron otra vez antes de enviar
        asignador = User.objects.filter(pk=datos['asignador_id']).first() if datos['asignador_id'] else None

        conexion = _buzon(asignador) or _buzon(destino)
        if not conexion:
            logger.warning('aviso_prospecto: sin buzón conectado para avisar del prospecto %s', p.id)
            return

        asunto, texto, html = _contenido(p, asignador, datos['url'], datos['origen'])
        msg = MIMEMultipart('alternative')
        remitente = _nombre(conexion.usuario) or conexion.correo_electronico
        msg['From'] = formataddr((f'{remitente} (CRM)', conexion.correo_electronico))
        msg['To'] = destino.email
        msg['Subject'] = asunto
        msg['Date'] = formatdate(localtime=True)
        msg['Message-ID'] = make_msgid()
        msg.attach(MIMEText(texto, 'plain', 'utf-8'))
        msg.attach(MIMEText(html, 'html', 'utf-8'))

        smtp = _get_smtp(conexion)
        try:
            smtp.sendmail(conexion.correo_electronico, [destino.email], msg.as_bytes())
        finally:
            try:
                smtp.quit()
            except Exception:
                pass
        logger.info('aviso_prospecto: prospecto %s avisado a usuario %s', p.id, destino.id)
    except Exception:
        logger.exception('aviso_prospecto: falló el envío')
    finally:
        close_old_connections()


def _etiqueta(obj, campo):
    valor = getattr(obj, campo, '') or ''
    if not valor:
        return ''
    try:
        return getattr(obj, f'get_{campo}_display')() or valor
    except Exception:
        return valor


def _contenido(p, asignador, url, origen):
    quien = _nombre(asignador) or origen or 'el CRM'
    cliente = p.cliente.nombre_empresa if p.cliente_id else ''
    contacto = p.contacto.nombre if p.contacto_id and p.contacto else ''
    filas = [
        ('Prospecto', p.nombre),
        ('Cliente', cliente),
        ('Contacto', contacto),
        ('Producto', _etiqueta(p, 'producto')),
        ('Área', _etiqueta(p, 'area')),
        ('Pipeline', _etiqueta(p, 'tipo_pipeline')),
        ('Asignado por', quien),
    ]
    filas = [(k, str(v)) for k, v in filas if v]
    comentarios = (p.comentarios or '').strip()
    if len(comentarios) > 600:
        comentarios = comentarios[:600].rstrip() + '…'

    asunto = f'Te asignaron un prospecto: {p.nombre}'
    if cliente and cliente not in p.nombre:
        asunto += f' ({cliente})'

    texto = (
        f'{quien} te asignó un prospecto en el CRM.\n\n'
        + '\n'.join(f'{k}: {v}' for k, v in filas)
        + (f'\n\nComentarios:\n{comentarios}' if comentarios else '')
        + f'\n\nVer en el CRM: {url}\n'
    )

    filas_html = ''.join(
        f'<tr><td style="padding:7px 16px 7px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top">{escape(k)}</td>'
        f'<td style="padding:7px 0;color:#111827;font-size:14px;font-weight:500">{escape(v)}</td></tr>'
        for k, v in filas)
    coment_html = (
        '<div style="margin-top:18px;padding:14px 16px;background:#f5f7fa;border-radius:10px;'
        'color:#374151;font-size:13.5px;line-height:1.55;white-space:pre-wrap">'
        f'{escape(comentarios)}</div>') if comentarios else ''
    html = f'''<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f3f4f6">
<div style="max-width:560px;margin:0 auto;padding:28px 16px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:28px">
    <div style="font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#2563eb">Nuevo prospecto asignado</div>
    <div style="font-size:21px;font-weight:700;color:#111827;margin:8px 0 6px">{escape(p.nombre)}</div>
    <div style="font-size:14px;color:#4b5563;margin-bottom:18px">{escape(quien)} te asignó esta posible oportunidad.</div>
    <table cellpadding="0" cellspacing="0" style="border-collapse:collapse">{filas_html}</table>
    {coment_html}
    <div style="margin-top:24px">
      <a href="{escape(url)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:10px">Ver prospecto en el CRM</a>
    </div>
  </div>
  <div style="font-size:11.5px;color:#9ca3af;text-align:center;margin-top:14px">Aviso automático del CRM.</div>
</div></body></html>'''
    return asunto, texto, html
