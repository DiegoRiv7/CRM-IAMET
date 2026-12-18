# ----------------------------------------------------------------------
# views_leads_web.py — Integración de leads externos (página iamet-platform).
#
# La página web pública empuja cada lead de sus formularios al CRM:
#   POST /app/api/leads/web/   con header  Authorization: Bearer <token>
# El token vive en LeadWebConfig (Panel de Administración → Leads Web),
# igual que el responsable al que se asignan los prospectos creados.
# ----------------------------------------------------------------------

try:
    from .empresa import modulo_activo
except ImportError:  # instancia sin multiempresa: los módulos siempre están activos
    def modulo_activo(_nombre):
        return lambda vista: vista
import json
import logging
import secrets

from django.contrib.auth import authenticate
from django.contrib.auth.decorators import login_required
from django.contrib.auth.models import User
from django.db import transaction
from django.http import JsonResponse
from django.utils.crypto import constant_time_compare
from django.views.decorators.csrf import csrf_exempt

from .models import (
    Cliente, Contacto, LeadWeb, LeadWebConfig, Notificacion, Prospecto,
)
from .views_utils import crear_notificacion, is_supervisor

logger = logging.getLogger(__name__)

FUENTES_VALIDAS = {f[0] for f in LeadWeb.FUENTE_CHOICES}

TAMANO_LABELS = {
    '1-10': '1–10 empleados',
    '11-50': '11–50 empleados',
    '51-200': '51–200 empleados',
    '201-500': '201–500 empleados',
    '500+': 'Más de 500 empleados',
}


def _token_del_request(request):
    auth = request.headers.get('Authorization', '')
    if auth.startswith('Bearer '):
        return auth[7:].strip()
    return ''


def _sitio_por_token(token):
    """Devuelve el sitio (LeadWebConfig) cuyo token coincide, o None."""
    if not token:
        return None
    for cfg in LeadWebConfig.objects.select_related('responsable').all():
        if cfg.token and constant_time_compare(token, cfg.token):
            return cfg
    return None


# Grupo de Django (sin migración: se crea al vuelo) de los vendedores que entran
# a la Tienda a atender solo a sus clientes. Lo administra el panel de Permisos.
GRUPO_VENDEDOR_TIENDA = 'Vendedor Tienda'


@modulo_activo('sso_tienda')
@csrf_exempt
def api_validar_credenciales(request):
    """
    SSO para el panel de la Tienda del sitio web (iamet-platform).

    El staff administra la Tienda con su MISMA cuenta del CRM: el sitio envía aquí
    las credenciales tecleadas y el CRM las valida con Django auth, devolviendo el
    permiso `puede_editar_tienda`. NUNCA salen hashes — el CRM valida y responde.

        POST /app/api/auth/validar/
        Header:  Authorization: Bearer <token de servicio de LeadWebConfig>
        Body:    {"username": "<usuario o email>", "password": "..."}
        ->       {ok, user_id, username, nombre, email, es_supervisor,
                  puede_editar_tienda, vendedor_tienda}

    `vendedor_tienda`: el usuario está en el grupo "Vendedor Tienda" → entra a la
    Tienda solo para dar de alta y atender a SUS clientes (los ligados a su
    `user_id` como vendedor). No da permiso de administrar la Tienda.

    Respuestas: 401 token inválido / credenciales inválidas, 405 método, 400 JSON.
    """
    if request.method != 'POST':
        return JsonResponse({'ok': False, 'error': 'POST requerido'}, status=405)

    # Mismo token de servicio máquina-a-máquina que los leads web.
    LeadWebConfig.obtener()
    cfg = _sitio_por_token(_token_del_request(request))
    if not cfg:
        return JsonResponse({'ok': False, 'error': 'Token inválido'}, status=401)

    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'ok': False, 'error': 'JSON inválido'}, status=400)

    identificador = (data.get('username') or data.get('email') or '').strip()
    password = data.get('password') or ''
    if not identificador or not password:
        return JsonResponse({'ok': False, 'error': 'Credenciales incompletas'}, status=400)

    # Permitir iniciar sesión con email: resolver al username real.
    username = identificador
    if '@' in identificador:
        u = User.objects.filter(email__iexact=identificador).order_by('id').first()
        if u:
            username = u.username

    user = authenticate(username=username, password=password)
    if user is None or not user.is_active:
        return JsonResponse({'ok': False, 'error': 'Credenciales inválidas'}, status=401)

    profile = getattr(user, 'userprofile', None)
    # Supervisores siempre pueden; el resto necesita el flag (mismo criterio que Chat Web).
    puede = is_supervisor(user) or bool(getattr(profile, 'puede_editar_tienda', False))
    vendedor_tienda = user.groups.filter(name=GRUPO_VENDEDOR_TIENDA).exists()
    return JsonResponse({
        'ok': True,
        'user_id': user.id,
        'username': user.username,
        'nombre': (user.get_full_name() or user.username),
        'email': user.email or '',
        'es_supervisor': is_supervisor(user),
        'puede_editar_tienda': puede,
        'vendedor_tienda': vendedor_tienda,
    })


# ----------------------------------------------------------------------
# Cliente existente: antes de crear uno nuevo se busca en el CRM (RFC,
# correo del contacto, correo del cliente, dominio corporativo y nombre
# normalizado). Si existe, el prospecto/oportunidad es de SU responsable.
# ----------------------------------------------------------------------
_DOMINIOS_PUBLICOS = {
    'gmail.com', 'hotmail.com', 'hotmail.es', 'outlook.com', 'outlook.es', 'live.com', 'live.com.mx',
    'yahoo.com', 'yahoo.com.mx', 'icloud.com', 'me.com', 'mac.com', 'prodigy.net.mx', 'aol.com',
    'msn.com', 'protonmail.com', 'proton.me', 'gmx.com', 'mail.com', 'zoho.com',
}
# Fragmentos de razón social que se ignoran al comparar (al final del nombre).
_SUFIJOS_LEGALES = {
    'SA', 'S', 'A', 'DE', 'C', 'V', 'CV', 'R', 'L', 'RL', 'SRL', 'SAPI', 'SAB', 'SC', 'AC', 'SPR', 'RI',
    'SAS', 'INC', 'LLC', 'LTD', 'CORP', 'CO', 'P', 'I', 'B',
}


def _norm_empresa(nombre):
    """'BD México, S.A. de C.V.' → 'BD MEXICO'. Sin acentos, puntuación ni sufijos legales al final."""
    import re
    import unicodedata
    t = unicodedata.normalize('NFD', str(nombre or ''))
    t = ''.join(c for c in t if unicodedata.category(c) != 'Mn').upper()
    palabras = re.sub(r'[^A-Z0-9&]+', ' ', t).split()
    while palabras and palabras[-1] in _SUFIJOS_LEGALES:
        palabras.pop()
    return ' '.join(palabras)


def _mejor_cliente(ids):
    """Entre varios clientes iguales (duplicados), el que tiene responsable y más oportunidades."""
    from django.db.models import Count
    from .models import Cliente
    qs = (Cliente.objects.filter(id__in=ids).select_related('asignado_a')
          .annotate(n_opp=Count('oportunidades', distinct=True)))
    return sorted(qs, key=lambda c: (c.asignado_a_id is None, -c.n_opp, c.id))[0] if qs else None


def _buscar_cliente_existente(empresa='', email='', rfc='', nombre_contacto=''):
    """Devuelve (cliente, motivo) o (None, ''). Orden: RFC → correo exacto → nombre de la
    empresa → dominio del correo (este último solo si no escribió empresa: el nombre manda)."""
    from .models import Cliente, Contacto
    email = str(email or '').strip().lower()
    rfc = str(rfc or '').strip().upper()
    if rfc and rfc not in ('XAXX010101000', 'XEXX010101000'):
        c = Cliente.objects.filter(rfc__iexact=rfc).order_by('id').first()
        if c:
            return c, 'RFC'
    if email:
        ids = set(Contacto.objects.filter(email__iexact=email, cliente__isnull=False).values_list('cliente_id', flat=True))
        ids |= set(Cliente.objects.filter(email__iexact=email).values_list('id', flat=True))
        if ids:
            return _mejor_cliente(ids), 'correo'
    clave = _norm_empresa(empresa or nombre_contacto)
    if len(clave) >= 2:
        primera = clave.split()[0]
        ids = [c.id for c in Cliente.objects.filter(nombre_empresa__icontains=primera[:20]).only('id', 'nombre_empresa')
               if _norm_empresa(c.nombre_empresa) == clave]
        if ids:
            return _mejor_cliente(ids), 'nombre'
    dominio = email.rsplit('@', 1)[-1] if '@' in email else ''
    if not str(empresa or '').strip() and dominio and dominio not in _DOMINIOS_PUBLICOS:
        ids = set(Contacto.objects.filter(email__iendswith='@' + dominio, cliente__isnull=False).values_list('cliente_id', flat=True))
        ids |= set(Cliente.objects.filter(email__iendswith='@' + dominio).values_list('id', flat=True))
        if ids:
            # Solo si todos son la misma empresa (mismo nombre normalizado): si no, es ambiguo.
            nombres = {_norm_empresa(n) for n in Cliente.objects.filter(id__in=ids).values_list('nombre_empresa', flat=True)}
            if len(nombres) == 1:
                return _mejor_cliente(ids), 'dominio del correo'
    return None, ''


def _responsable_de_cliente(cliente):
    """Quién atiende a este cliente: su responsable; si no tiene, quien llevó su última oportunidad o prospecto."""
    from .models import Prospecto, TodoItem
    if not cliente:
        return None, ''
    if cliente.asignado_a_id and cliente.asignado_a.is_active:
        return cliente.asignado_a, 'responsable del cliente'
    opp = TodoItem.objects.filter(cliente=cliente, usuario__is_active=True).select_related('usuario').order_by('-id').first()
    if opp:
        return opp.usuario, 'última oportunidad del cliente'
    pr = Prospecto.objects.filter(cliente=cliente, usuario__is_active=True).select_related('usuario').order_by('-id').first()
    if pr:
        return pr.usuario, 'último prospecto del cliente'
    return None, ''


def _responsable_efectivo(cfg):
    """Responsable configurado, o un supervisor como respaldo para no perder leads."""
    if cfg.responsable and cfg.responsable.is_active:
        return cfg.responsable
    respaldo = User.objects.filter(is_superuser=True, is_active=True).order_by('id').first()
    if not respaldo:
        respaldo = User.objects.filter(groups__name='Supervisores', is_active=True).order_by('id').first()
    return respaldo


# ----------------------------------------------------------------------
# Vínculo tienda ↔ CRM: en la tienda (Clientes registrados) IAMET liga la
# cuenta de una empresa a un Cliente del CRM y a un vendedor. La tienda manda
# crmClienteId / crmVendedorId en cada evento de esa empresa y el CRM ya no
# adivina: usa ese cliente y ese vendedor. Nunca cambia Cliente.asignado_a de
# un cliente que ya existía (el vendedor solo atiende lo que llega de la tienda).
# ----------------------------------------------------------------------

def _id_entero(valor):
    try:
        n = int(valor)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _vinculo_tienda(data):
    """(cliente, vendedor) que mandó la tienda; None en lo que no venga o no sirva."""
    cliente = vendedor = None
    cid = _id_entero(data.get('crmClienteId'))
    vid = _id_entero(data.get('crmVendedorId'))
    if data.get('crmClienteId') not in (None, '') and not cid:
        logger.warning(f"[tienda-vinculo] crmClienteId inválido: {data.get('crmClienteId')!r}")
    if data.get('crmVendedorId') not in (None, '') and not vid:
        logger.warning(f"[tienda-vinculo] crmVendedorId inválido: {data.get('crmVendedorId')!r}")
    if cid:
        cliente = Cliente.objects.select_related('asignado_a').filter(id=cid).first()
        if not cliente:
            logger.warning(f'[tienda-vinculo] El cliente {cid} ya no existe en el CRM; se busca como siempre.')
    if vid:
        vendedor = User.objects.filter(id=vid, is_active=True).first()
        if not vendedor:
            logger.warning(f'[tienda-vinculo] El vendedor {vid} no existe o está inactivo; se asigna como siempre.')
    return cliente, vendedor


def _nombre_usuario(u):
    return (u.get_full_name() or u.username) if u else ''


def _url_cliente(request, cliente):
    try:
        return request.build_absolute_uri(f'/app/todos/?tab=crm&open_cliente={cliente.id}')
    except Exception:
        return ''


def _cliente_json(request, c):
    r = c.asignado_a if c.asignado_a_id else None
    return {
        'id': c.id,
        'nombre': c.nombre_empresa,
        'rfc': c.rfc or '',
        'responsable': {'id': r.id, 'nombre': _nombre_usuario(r)} if r else None,
        'url': _url_cliente(request, c),
    }


def _sitio_o_error(request):
    """Token de la tienda (mismo de los leads). Devuelve (sitio, None) o (None, respuesta de error)."""
    LeadWebConfig.obtener()
    cfg = _sitio_por_token(_token_del_request(request))
    if not cfg:
        return None, JsonResponse({'success': False, 'error': 'Token inválido'}, status=401)
    return cfg, None


def _vendedores():
    """Usuarios activos que pueden atender clientes (todos menos los ingenieros)."""
    qs = User.objects.filter(is_active=True).exclude(userprofile__rol='ingeniero')
    return sorted(qs, key=lambda u: _nombre_usuario(u).lower())


@modulo_activo('leads_web')
@csrf_exempt
def api_tienda_vendedores(request):
    """GET /app/api/tienda/vendedores/ → vendedores para ligar una empresa de la tienda."""
    if request.method != 'GET':
        return JsonResponse({'success': False, 'error': 'GET requerido'}, status=405)
    _cfg, error = _sitio_o_error(request)
    if error:
        return error
    return JsonResponse({'success': True, 'vendedores': [
        {'id': u.id, 'username': u.username, 'nombre': _nombre_usuario(u), 'email': u.email or ''}
        for u in _vendedores()
    ]})


@modulo_activo('leads_web')
@csrf_exempt
def api_tienda_clientes(request):
    """
    GET  /app/api/tienda/clientes/?q=texto → busca por empresa, RFC o correo (mín. 2 letras, máx. 20).
    POST /app/api/tienda/clientes/ {nombre_empresa, rfc?, email?, telefono?, contacto?:{nombre,email,telefono},
                                    vendedor_id, forzar?} → crea el cliente con ese vendedor como responsable.
         409 si ya hay uno con el mismo RFC (o el mismo nombre, salvo forzar): devuelve ese cliente para ligarlo.
    """
    _cfg, error = _sitio_o_error(request)
    if error:
        return error
    from django.db.models import Q

    if request.method == 'GET':
        q = str(request.GET.get('q') or '').strip()[:100]
        if len(q) < 2:
            return JsonResponse({'success': True, 'clientes': []})
        por_contacto = Contacto.objects.filter(email__icontains=q, cliente__isnull=False).values_list('cliente_id', flat=True)
        qs = (Cliente.objects.filter(Q(nombre_empresa__icontains=q) | Q(rfc__iexact=q) | Q(email__icontains=q)
                                     | Q(id__in=list(por_contacto[:50])))
              .select_related('asignado_a').order_by('nombre_empresa')[:20])
        return JsonResponse({'success': True, 'clientes': [_cliente_json(request, c) for c in qs]})

    if request.method != 'POST':
        return JsonResponse({'success': False, 'error': 'GET o POST requerido'}, status=405)
    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)
    if not isinstance(data, dict):
        return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)

    nombre = str(data.get('nombre_empresa') or '').strip()[:200]
    rfc = str(data.get('rfc') or '').strip().upper()[:20]
    email = str(data.get('email') or '').strip()[:254]
    telefono = str(data.get('telefono') or '').strip()[:20]
    contacto = data.get('contacto') if isinstance(data.get('contacto'), dict) else {}
    if len(nombre) < 2:
        return JsonResponse({'success': False, 'error': 'Escribe el nombre de la empresa'}, status=400)
    vendedor = User.objects.filter(id=_id_entero(data.get('vendedor_id')) or 0, is_active=True).first()
    if not vendedor:
        return JsonResponse({'success': False, 'error': 'Elige un vendedor activo'}, status=400)

    if rfc and rfc not in ('XAXX010101000', 'XEXX010101000'):
        previo = Cliente.objects.select_related('asignado_a').filter(rfc__iexact=rfc).order_by('id').first()
        if previo:
            return JsonResponse({'success': False, 'motivo': 'rfc', 'error': 'Ya hay un cliente con ese RFC en el CRM',
                                 'cliente': _cliente_json(request, previo)}, status=409)
    if not data.get('forzar'):
        clave = _norm_empresa(nombre)
        if len(clave) >= 2:
            iguales = [c for c in Cliente.objects.filter(nombre_empresa__icontains=clave.split()[0][:20]).select_related('asignado_a')[:200]
                       if _norm_empresa(c.nombre_empresa) == clave]
            if iguales:
                return JsonResponse({'success': False, 'motivo': 'nombre', 'error': 'Ya hay un cliente con ese nombre en el CRM',
                                     'cliente': _cliente_json(request, iguales[0])}, status=409)

    c_nombre = str(contacto.get('nombre') or '').strip()[:100]
    c_email = str(contacto.get('email') or '').strip()[:254]
    c_tel = str(contacto.get('telefono') or '').strip()[:30]
    try:
        with transaction.atomic():
            cliente = Cliente.objects.create(
                nombre_empresa=nombre, rfc=rfc, contacto_principal=c_nombre or None,
                telefono=telefono or c_tel[:20] or None, email=email or c_email or None, asignado_a=vendedor,
            )
            if c_nombre or c_email:
                Contacto.objects.create(nombre=c_nombre or c_email, email=c_email, telefono=c_tel, cliente=cliente)
    except Exception as e:
        logger.error(f'[tienda-vinculo] No se pudo crear el cliente {nombre!r}: {e}')
        return JsonResponse({'success': False, 'error': 'Error interno al crear el cliente'}, status=500)
    logger.info(f'[tienda-vinculo] Cliente {cliente.id} creado desde la tienda, responsable {vendedor.username}')
    return JsonResponse({'success': True, 'cliente': _cliente_json(request, cliente)}, status=201)


def _comentarios_prospecto(data, sitio_nombre='iamet.mx'):
    """Arma el bloque de comentarios del Prospecto con todo el contexto del lead."""
    lineas = ['Lead recibido desde la página web (%s).' % sitio_nombre, '']
    nombre = (data.get('contactName') or data.get('nombre') or '').strip()
    email = (data.get('email') or '').strip()
    telefono = (data.get('phone') or data.get('telefono') or '').strip()
    if nombre:
        lineas.append(f'• Contacto: {nombre}')
    if email:
        lineas.append(f'• Correo: {email}')
    if telefono:
        lineas.append(f'• Teléfono: {telefono}')
    industria = (data.get('industry') or data.get('industria') or '').strip()
    tamano = (data.get('companySize') or data.get('tamano_empresa') or '').strip()
    vertical = (data.get('verticalSlug') or data.get('vertical') or '').strip()
    if industria:
        lineas.append(f'• Industria: {industria}')
    if tamano:
        lineas.append(f'• Tamaño de empresa: {TAMANO_LABELS.get(tamano, tamano)}')
    if vertical:
        lineas.append(f'• Vertical de interés: {vertical}')
    descripcion = (data.get('problemDescription') or data.get('descripcion') or '').strip()
    if descripcion:
        lineas += ['', 'Mensaje del cliente:', f'"{descripcion}"']
    utm = []
    for campo, etiqueta in (('utmSource', 'fuente'), ('utmMedium', 'medio'), ('utmCampaign', 'campaña')):
        valor = (data.get(campo) or data.get(campo.lower()) or '').strip()
        if valor:
            utm.append(f'{etiqueta}: {valor}')
    if utm:
        lineas += ['', 'Campaña de origen — ' + ' · '.join(utm)]

    # Campos EXTRA: cada formulario puede traer campos propios (ciudad,
    # servicio de interés, etc.). Todo lo que no reconocemos se muestra tal
    # cual como línea adicional — el vendedor no pierde ningún dato.
    conocidos = {
        'company', 'empresa', 'contactname', 'nombre', 'email', 'phone',
        'telefono', 'industry', 'industria', 'companysize', 'tamano_empresa',
        'problemdescription', 'descripcion', 'verticalslug', 'vertical',
        'source', 'fuente', 'externalid', 'external_id', 'gclid', 'fbclid',
        'msclkid', 'referrer', 'landingurl', 'firstpage', 'sessionid',
        'score', 'scorebreakdown', 'notes', 'crmclienteid', 'crmvendedorid',
    }
    extras = []
    for clave, valor in data.items():
        if not isinstance(clave, str) or clave.lower() in conocidos or clave.lower().startswith('utm'):
            continue
        if isinstance(valor, (int, float)):
            valor = str(valor)
        if not isinstance(valor, str) or not valor.strip():
            continue
        import re as _re
        etiqueta = _re.sub(r'(?<=[a-z])(?=[A-Z])', ' ', clave.replace('_', ' ')).strip().capitalize()
        extras.append(f'• {etiqueta}: {valor.strip()[:150]}')
        if len(extras) >= 10:
            break
    if extras:
        lineas += ['', 'Otros datos del formulario:'] + extras
    return '\n'.join(lineas)


@modulo_activo('leads_web')
@csrf_exempt
def api_leads_web(request):
    """Recibe un lead desde la página web y lo convierte en Prospecto."""
    if request.method != 'POST':
        return JsonResponse({'success': False, 'error': 'POST requerido'}, status=405)

    LeadWebConfig.obtener()  # garantiza que exista el sitio default con token
    cfg = _sitio_por_token(_token_del_request(request))
    if not cfg:
        return JsonResponse({'success': False, 'error': 'Token inválido'}, status=401)
    if not cfg.activo:
        return JsonResponse({'success': False, 'error': 'Integración desactivada para este sitio'}, status=503)

    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)

    empresa = (data.get('company') or data.get('empresa') or '').strip()[:200]
    nombre_contacto = (data.get('contactName') or data.get('nombre') or '').strip()[:200]
    email = (data.get('email') or '').strip()[:254]
    telefono = (data.get('phone') or data.get('telefono') or '').strip()[:30]
    fuente = (data.get('source') or data.get('fuente') or 'form').strip()
    if fuente not in FUENTES_VALIDAS:
        fuente = 'otro'
    external_id = str(data.get('externalId') or data.get('external_id') or '').strip()[:100]

    if not (empresa or nombre_contacto or email):
        return JsonResponse({'success': False, 'error': 'Se requiere al menos empresa, nombre o email'}, status=400)

    # Anti-duplicados: si la web reintenta el mismo lead, respondemos OK sin recrear.
    if external_id:
        previo = LeadWeb.objects.filter(external_id=external_id, fuente=fuente,
                                        sitio=cfg).exclude(estado='error').first()
        if previo:
            return JsonResponse({
                'success': True, 'duplicado': True,
                'lead_id': previo.id, 'prospecto_id': previo.prospecto_id,
            })

    responsable = _responsable_efectivo(cfg)
    if not responsable:
        return JsonResponse({'success': False, 'error': 'No hay responsable configurado'}, status=500)

    try:
        with transaction.atomic():
            nombre_cliente = empresa or nombre_contacto or email
            # Empresa de la tienda ligada a un cliente y un vendedor del CRM: no se adivina.
            cliente_vinc, vendedor_vinc = _vinculo_tienda(data)
            if cliente_vinc:
                cliente, motivo_cliente = cliente_vinc, 'vínculo de la tienda'
            else:
                cliente, motivo_cliente = _buscar_cliente_existente(empresa, email, '', nombre_contacto)
            if vendedor_vinc:
                responsable = vendedor_vinc
                if cliente:
                    data = {**data, 'clienteExistente': f'{cliente.nombre_empresa} (por {motivo_cliente}; vendedor ligado en la tienda)'}
            elif cliente:
                # Cliente que ya tenemos: el prospecto es de quien lo atiende.
                dueno, por_que = _responsable_de_cliente(cliente)
                if dueno:
                    responsable = dueno
                    data = {**data, 'clienteExistente': f'{cliente.nombre_empresa} (encontrado por {motivo_cliente}; asignado por {por_que})'}
            if not cliente:
                cliente = Cliente.objects.create(
                    nombre_empresa=nombre_cliente,
                    contacto_principal=nombre_contacto or None,
                    telefono=telefono or None,
                    email=email or None,
                    asignado_a=responsable,
                    es_prospecto=True,
                )

            contacto = None
            if nombre_contacto or email:
                if email:
                    contacto = Contacto.objects.filter(cliente=cliente, email__iexact=email).first()
                if not contacto:
                    contacto = Contacto.objects.create(
                        nombre=nombre_contacto or email,
                        email=email,
                        telefono=telefono,
                        cliente=cliente,
                    )

            # El usuario pidió (2026-08-19) que el Área del prospecto muestre la
            # industria que la persona eligió en el formulario web, y que el
            # producto quede VACÍO — no sabemos qué marca busca hasta calificarlo.
            industria = (data.get('industry') or data.get('industria') or '').strip()[:50]
            # Inscripciones de IAMET Academy: el mensaje llega como "Solicita el
            # curso: ..." — el prospecto se nombra como solicitud de curso y el
            # producto queda en CURSO para distinguirlo en el kanban.
            mensaje_lead = str(data.get('problemDescription') or data.get('descripcion') or '').strip()
            es_curso = mensaje_lead.lower().startswith('solicita el curso')
            es_cotizacion = fuente == 'quote'
            # Tienda en línea: "¿Necesitas instalación o configuración?" en la ficha del producto.
            es_instalacion = mensaje_lead.lower().startswith('solicitud de instalación o configuración')
            # Tienda en línea: "Solicitar crédito" en Mi nivel (empresas sin Crédito IAMET).
            es_credito = mensaje_lead.lower().startswith('solicitud de crédito')
            prospecto = Prospecto.objects.create(
                usuario=responsable,
                nombre=(f'Solicitud de curso — {nombre_cliente}' if es_curso
                        else f'Solicitud de instalación — {nombre_cliente}' if es_instalacion
                        else f'Solicitud de crédito — {nombre_cliente}' if es_credito
                        else f'Cotización de tienda — {nombre_cliente}' if es_cotizacion
                        else f'Solicitud web — {nombre_cliente}')[:200],
                cliente=cliente,
                contacto=contacto,
                producto='CURSO' if es_curso else '',
                area=industria or 'SISTEMAS',
                comentarios=_comentarios_prospecto(data, cfg.nombre),
            )

            from .aviso_prospecto import avisar_asignacion
            avisar_asignacion(prospecto, request=request,
                              origen='Cotización en la tienda en línea' if es_cotizacion else 'Formulario del sitio web')

            lead = LeadWeb.objects.create(
                external_id=external_id,
                fuente=fuente,
                empresa=empresa,
                nombre_contacto=nombre_contacto,
                email=email,
                telefono=telefono,
                payload=data,
                prospecto=prospecto,
                cliente=cliente,
                estado='procesado',
                sitio=cfg,
            )
    except Exception as e:
        logger.error(f'[leads-web] Error procesando lead: {e}')
        try:
            LeadWeb.objects.create(
                external_id=external_id, fuente=fuente, empresa=empresa,
                nombre_contacto=nombre_contacto, email=email, telefono=telefono,
                payload=data, estado='error', error=str(e)[:1000], sitio=cfg,
            )
        except Exception:
            pass
        return JsonResponse({'success': False, 'error': 'Error interno al procesar el lead'}, status=500)

    _notificar_lead_nuevo(cfg, responsable, lead)
    return JsonResponse({'success': True, 'lead_id': lead.id, 'prospecto_id': prospecto.id})


def _notificar_lead_nuevo(cfg, responsable, lead):
    """Avisa al responsable (y opcionalmente a supervisores) del lead nuevo."""
    quien = lead.nombre_contacto or lead.email or 'Alguien'
    empresa = f' de {lead.empresa}' if lead.empresa else ''
    titulo = 'Nuevo lead desde la página web'
    sitio = lead.sitio.nombre if lead.sitio else 'la página web'
    mensaje = f'{quien}{empresa} pidió información en {sitio}. Ya está en tu kanban de prospección.'
    destinatarios = {responsable.id: responsable}
    if cfg.notificar_supervisores:
        for sup in User.objects.filter(groups__name='Supervisores', is_active=True):
            destinatarios.setdefault(sup.id, sup)
    for u in destinatarios.values():
        try:
            Notificacion.objects.create(
                usuario_destinatario=u,
                tipo='lead_web',
                titulo=titulo,
                mensaje=mensaje,
                prospecto=lead.prospecto,
            )
        except Exception as e:
            logger.warning(f'[leads-web] No se pudo notificar a {u}: {e}')


@modulo_activo('leads_web')
@login_required
def api_admin_leads_web(request):
    """Panel de Administración → Leads Web: sitios conectados + últimos leads."""
    if not is_supervisor(request.user):
        return JsonResponse({'error': 'No autorizado'}, status=403)

    LeadWebConfig.obtener()  # garantiza que exista al menos el sitio default

    if request.method == 'POST':
        try:
            data = json.loads(request.body)
        except (json.JSONDecodeError, ValueError):
            return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)

        accion = data.get('accion', '')
        if accion == 'crear_sitio':
            nombre = (data.get('nombre') or '').strip()[:80]
            if not nombre:
                return JsonResponse({'success': False, 'error': 'Nombre del sitio requerido'}, status=400)
            if LeadWebConfig.objects.filter(nombre__iexact=nombre).exists():
                return JsonResponse({'success': False, 'error': 'Ya existe un sitio con ese nombre'}, status=400)
            LeadWebConfig.objects.create(nombre=nombre, token=secrets.token_urlsafe(32))
        else:
            try:
                cfg = LeadWebConfig.objects.get(id=int(data.get('sitio_id')))
            except (LeadWebConfig.DoesNotExist, ValueError, TypeError):
                return JsonResponse({'success': False, 'error': 'Sitio no encontrado'}, status=404)
            if accion == 'regenerar_token':
                cfg.token = secrets.token_urlsafe(32)
                cfg.save(update_fields=['token', 'fecha_actualizacion'])
            elif accion == 'eliminar_sitio':
                if cfg.leads.exists():
                    return JsonResponse({'success': False, 'error': 'Este sitio ya recibió leads; mejor desactívalo'}, status=400)
                cfg.delete()
            else:
                if 'nombre' in data:
                    nombre = (data.get('nombre') or '').strip()[:80]
                    if nombre:
                        cfg.nombre = nombre
                if 'responsable_id' in data:
                    rid = data.get('responsable_id')
                    if rid:
                        try:
                            cfg.responsable = User.objects.get(id=int(rid), is_active=True)
                        except (User.DoesNotExist, ValueError, TypeError):
                            return JsonResponse({'success': False, 'error': 'Usuario no encontrado'}, status=400)
                    else:
                        cfg.responsable = None
                if 'activo' in data:
                    cfg.activo = bool(data['activo'])
                if 'notificar_supervisores' in data:
                    cfg.notificar_supervisores = bool(data['notificar_supervisores'])
                cfg.save()

    sitios = [{
        'id': c.id,
        'nombre': c.nombre,
        'responsable_id': c.responsable_id,
        'activo': c.activo,
        'notificar_supervisores': c.notificar_supervisores,
        'token': c.token,
        'leads_recibidos': c.leads.count(),
    } for c in LeadWebConfig.objects.all().order_by('id')]

    leads = []
    for l in LeadWeb.objects.select_related('prospecto', 'sitio')[:30]:
        leads.append({
            'id': l.id,
            'fecha': l.fecha_creacion.strftime('%d/%m/%Y %H:%M'),
            'empresa': l.empresa,
            'contacto': l.nombre_contacto,
            'email': l.email,
            'telefono': l.telefono,
            'fuente': l.get_fuente_display(),
            'sitio': l.sitio.nombre if l.sitio else '—',
            'estado': l.estado,
            'prospecto_id': l.prospecto_id,
            'prospecto_etapa': l.prospecto.get_etapa_display() if l.prospecto else '',
        })

    usuarios = [
        {'id': u.id, 'nombre': (f'{u.first_name} {u.last_name}'.strip() or u.username)}
        for u in User.objects.filter(is_active=True).order_by('first_name', 'last_name', 'username')
    ]

    return JsonResponse({
        'success': True,
        'sitios': sitios,
        'endpoint': request.build_absolute_uri('/app/api/leads/web/'),
        'usuarios': usuarios,
        'leads': leads,
    })


# ----------------------------------------------------------------------
# Ventas de la tienda en línea → Oportunidad vendida (y su avance).
#
#   POST /app/api/tienda/venta/   Authorization: Bearer <token del sitio>
#   {folio, estado, empresa, contactName, email, phone, subtotal (sin IVA),
#    total, items:[{name, sku, qty, unitPrice}], paymentMethod, delivery, url}
#
# Misma llave y mismo responsable que los leads del sitio (LeadWebConfig). La
# primera vez crea la oportunidad (probabilidad 100) en el pipeline runrate; las
# siguientes solo mueven su etapa. Si el cliente había cotizado en la tienda, se
# liga a ese prospecto y lo cierra como ganado. Idempotente por folio (PO).
# ----------------------------------------------------------------------

ETAPA_VENTA_TIENDA = {
    'confirmado': ('Vendido s/PO', 100),
    'pagado': ('Vendido c/PO', 100),
    'surtiendo': ('En Tránsito', 100),
    'en_almacen': ('Equipo Recibido', 100),
    'listo_retiro': ('Equipo Recibido', 100),
    'en_camino': ('Programado', 100),
    'entregado': ('Entregado', 100),
    'cancelado': ('Perdido', 0),
}
PREFIJO_VENTA_TIENDA = 'Tienda en línea · '

# Orden de las etapas de una venta de la tienda. Lo que manda la tienda solo
# hace AVANZAR la oportunidad: si el vendedor ya la movió más adelante (En
# Tránsito, Equipo Recibido, Facturado…), un aviso viejo no la regresa.
# 'Perdido' (pedido cancelado) siempre se aplica.
ORDEN_ETAPAS_TIENDA = [
    'Vendido s/PO', 'Vendido c/PO', 'En Tránsito', 'Equipo Recibido', 'Programado',
    'Entregado', 'Confirmar Factura', 'Facturado', 'Esperando Pago', 'Ganado',
]


def _etapa_avanza(actual, nueva):
    if nueva == 'Perdido' or actual not in ORDEN_ETAPAS_TIENDA:
        return True
    if nueva not in ORDEN_ETAPAS_TIENDA:
        return False
    return ORDEN_ETAPAS_TIENDA.index(nueva) > ORDEN_ETAPAS_TIENDA.index(actual)


def _comentarios_venta(data):
    lineas = ['Venta en la tienda en línea.', '']
    for etiqueta, campo in (('Contacto', 'contactName'), ('Correo', 'email'), ('Teléfono', 'phone'),
                            ('Pago', 'paymentMethod'), ('Entrega', 'delivery')):
        valor = str(data.get(campo) or '').strip()
        if valor:
            lineas.append(f'• {etiqueta}: {valor[:200]}')
    items = data.get('items') if isinstance(data.get('items'), list) else []
    if items:
        lineas += ['', 'Productos:']
        for it in items[:60]:
            if not isinstance(it, dict):
                continue
            try:
                precio = f"${float(it.get('unitPrice') or 0):,.2f}"
            except (TypeError, ValueError):
                precio = ''
            sku = f" ({str(it.get('sku'))[:40]})" if it.get('sku') else ''
            lineas.append(f"• {it.get('qty', 1)} × {str(it.get('name') or '')[:120]}{sku} — {precio} c/u sin IVA")
    try:
        lineas += ['', f"Subtotal sin IVA: ${float(data.get('subtotal') or 0):,.2f} · Total con IVA: ${float(data.get('total') or 0):,.2f}"]
    except (TypeError, ValueError):
        pass
    url = str(data.get('url') or '').strip()
    if url.startswith('http'):
        lineas.append(f'Pedido en la tienda: {url[:300]}')
    return '\n'.join(lineas)


TITULO_TAREA_FACTURA = 'Solicitud de facturación'


def _usuario_crm(identificador):
    ident = str(identificador or '').strip()
    if not ident:
        return None
    return (User.objects.filter(username__iexact=ident, is_active=True).first()
            or User.objects.filter(email__iexact=ident, is_active=True).order_by('id').first())


def _pesos(valor):
    try:
        return f"${float(valor or 0):,.2f}"
    except (TypeError, ValueError):
        return ''


def _descripcion_tarea_factura(folio, data, factura):
    lineas = [f'El cliente pidió factura de su compra en la tienda en línea (pedido {folio}).', '', 'Datos fiscales:']
    for etiqueta, campo in (('RFC', 'rfc'), ('Razón social', 'razon'), ('Régimen fiscal', 'regimen'),
                            ('C.P. fiscal', 'cp'), ('Uso de CFDI', 'uso'), ('Enviar la factura a', 'email')):
        lineas.append(f"• {etiqueta}: {str(factura.get(campo) or '—').strip()[:200]}")
    lineas += ['', 'Cliente:']
    for etiqueta, campo in (('Empresa', 'empresa'), ('Contacto', 'contactName'), ('Correo', 'email'), ('Teléfono', 'phone')):
        valor = str(data.get(campo) or '').strip()
        if valor:
            lineas.append(f'• {etiqueta}: {valor[:200]}')
    items = data.get('items') if isinstance(data.get('items'), list) else []
    lineas += ['', 'Cotización de lo que compró (precios sin IVA):']
    for it in items[:60]:
        if not isinstance(it, dict):
            continue
        try:
            qty = float(it.get('qty') or 1)
            importe = _pesos(qty * float(it.get('unitPrice') or 0))
        except (TypeError, ValueError):
            qty, importe = it.get('qty', 1), ''
        sku = f" ({str(it.get('sku'))[:40]})" if it.get('sku') else ''
        lineas.append(f"• {it.get('qty', 1)} × {str(it.get('name') or '')[:120]}{sku} — {_pesos(it.get('unitPrice'))} c/u = {importe}")
    lineas += ['', f"Subtotal: {_pesos(data.get('subtotal'))}", f"IVA: {_pesos(data.get('iva'))}", f"Total: {_pesos(data.get('total'))}", '']
    pago = ' · '.join(x for x in (str(data.get('paymentMethod') or '').strip(), str(data.get('pagoReferencia') or '').strip(),
                                  str(data.get('pagadoEn') or '').strip()) if x)
    if pago:
        lineas.append(f'• Pago: {pago[:200]}')
    entrega = str(data.get('delivery') or '').strip()
    if entrega:
        lineas.append(f'• Entrega: {entrega[:200]}')
    url = str(data.get('url') or '').strip()
    if url.startswith('http'):
        lineas.append(f'• Pedido en la tienda: {url[:300]}')
    lineas += ['', 'Al timbrarla: sube la factura (PDF y XML) al Drive de esta oportunidad, carpeta "Tienda en línea", y márcala como enviada en el panel de la tienda.', '', 'Origen: Tienda en línea.']
    return '\n'.join(lineas)


def _tarea_factura(opp, cfg, folio, estado, data):
    """Tarea (no actividad) para facturar la compra. Una sola por pedido; si se cancela, se cancela."""
    from .models import Tarea
    existente = Tarea.objects.filter(oportunidad=opp, titulo__startswith=TITULO_TAREA_FACTURA).first()
    if estado == 'cancelado':
        if existente and existente.estado not in ('completada', 'cancelada'):
            existente.estado = 'cancelada'
            existente.save(update_fields=['estado'])
        return None
    factura = data.get('factura')
    if existente or not isinstance(factura, dict) or estado == 'confirmado':  # se factura ya cobrado
        return existente.id if existente else None
    responsable_base = _responsable_efectivo(cfg)
    asignado = _usuario_crm(factura.get('responsable')) or responsable_base
    creador = _usuario_crm(factura.get('creador')) or responsable_base or asignado
    if not creador:
        return None
    nombre_cliente = (opp.cliente.nombre_empresa if opp.cliente_id else '') or str(factura.get('razon') or 'Cliente')
    tarea = Tarea.objects.create(
        titulo=f'{TITULO_TAREA_FACTURA} — {nombre_cliente} · Tienda en línea'[:200],
        descripcion=_descripcion_tarea_factura(folio, data, factura),
        oportunidad=opp,
        cliente=opp.cliente,
        creado_por=creador,
        asignado_a=asignado,
        prioridad='alta',
        estado='pendiente',
    )
    if asignado and asignado != creador:
        crear_notificacion(
            usuario_destinatario=asignado, tipo='tarea_asignada', titulo='Solicitud de facturación (tienda en línea)',
            mensaje=f'{nombre_cliente} pidió factura de su compra en la tienda (pedido {folio}).',
            tarea_id=tarea.id, tarea_titulo=tarea.titulo, oportunidad=opp, usuario_remitente=creador,
        )
    return tarea.id


TITULO_TAREA_OC = 'Solicitud de orden de compra'


def _descripcion_tarea_oc(folio, data, compra):
    lineas = [f'Se vendió en la tienda en línea (pedido {folio}). Genera la orden de compra al mayorista para surtirlo.', '']
    pedido = compra.get('pedido') if isinstance(compra.get('pedido'), dict) else None
    if pedido and pedido.get('numero'):
        modo = ' (simulado)' if pedido.get('modo') == 'simulado' else ''
        lineas.append(f"• Pedido ya colocado por la tienda en {str(pedido.get('proveedor') or 'el mayorista')[:60]}: "
                      f"{str(pedido.get('numero'))[:40]}{modo} · estado: {str(pedido.get('estado') or '')[:30]}")
    elif pedido and pedido.get('estado') == 'error':
        lineas.append(f"• ⚠️ La tienda NO pudo colocar el pedido al mayorista: {str(pedido.get('error') or '')[:200]}. Hay que pedirlo a mano.")
    elif _lineas_manuales(compra) and len(_lineas_manuales(compra)) == len([x for x in (compra.get('lineas') or []) if isinstance(x, dict)]):
        lineas.append(f'• Todo este pedido se pide A MANO (ver la tarea "{TITULO_TAREA_MANUAL}" del vendedor).')
    else:
        lineas.append('• La tienda aún no tiene número de pedido del mayorista (se agrega aquí en cuanto lo tenga).')
    if _lineas_manuales(compra) and pedido and pedido.get('numero'):
        lineas.append(f'• Ojo: las líneas marcadas ✋ no van en ese pedido; se piden a mano (tarea "{TITULO_TAREA_MANUAL}").')
    entrega = str(compra.get('entrega') or '').strip()
    if entrega:
        lineas.append(f'• Entrega del mayorista: {entrega[:120]}')
    lineas += ['', 'Qué comprar:']
    total_costo, moneda_total, completo = 0.0, '', True
    for it in (compra.get('lineas') if isinstance(compra.get('lineas'), list) else [])[:60]:
        if not isinstance(it, dict):
            continue
        qty = it.get('qty', 1)
        prov = ' · '.join(x for x in (str(it.get('proveedor') or '').strip(), str(it.get('partNumber') or '').strip()) if x)
        costo_txt = ''
        try:
            costo = float(it.get('costo'))
            moneda = str(it.get('moneda') or '').strip()[:8]
            costo_txt = f' — costo {_pesos(costo)} {moneda} c/u'.rstrip()
            total_costo += costo * float(qty or 1)
            moneda_total = moneda_total or moneda
        except (TypeError, ValueError):
            completo = False
        a_mano = ' · ✋ PEDIR A MANO' if it.get('manual') else ''
        lineas.append(f"• {qty} × {str(it.get('name') or '')[:120]}{f' ({prov[:80]})' if prov else ''}{costo_txt} · vendido a {_pesos(it.get('precio'))} c/u{a_mano}")
    if total_costo:
        lineas.append(f"Costo estimado total: {_pesos(total_costo)} {moneda_total}{'' if completo else ' (faltan costos de algunas líneas)'} — costo de lista de hoy; confírmalo en el portal.")
    lineas += ['', f"Venta: subtotal {_pesos(data.get('subtotal'))} + IVA {_pesos(data.get('iva'))} = {_pesos(data.get('total'))}"]
    cliente = ' · '.join(str(data.get(c) or '').strip()[:120] for c in ('empresa', 'contactName', 'email', 'phone') if str(data.get(c) or '').strip())
    if cliente:
        lineas.append(f'• Cliente: {cliente}')
    if data.get('delivery'):
        lineas.append(f"• Entrega al cliente: {str(data.get('delivery'))[:200]}")
    lineas += ['', 'Al terminar: sube la orden de compra al Drive de esta oportunidad, carpeta "Tienda en línea".', '', 'Origen: Tienda en línea.']
    return '\n'.join(lineas)


TITULO_TAREA_MANUAL = 'Pedir manualmente al mayorista'


def _lineas_manuales(compra):
    return [it for it in (compra.get('lineas') if isinstance(compra.get('lineas'), list) else [])
            if isinstance(it, dict) and it.get('manual')]


def _descripcion_tarea_manual(folio, data, compra, manuales):
    lineas = [f'Se vendió en la tienda en línea (pedido {folio}) algo que NO se pide solo por la API.',
              'El cliente ya pagó y ve su pedido normal ("surtiendo"). Pídelo tú en el portal del mayorista.', '', 'Qué pedir:']
    for it in manuales[:60]:
        prov = ' · '.join(x for x in (str(it.get('proveedor') or '').strip(), str(it.get('partNumber') or '').strip()) if x)
        motivo = str(it.get('motivoManual') or '').strip()
        lineas.append(f"• {it.get('qty', 1)} × {str(it.get('name') or '')[:120]}{f' ({prov[:80]})' if prov else ''}{f' — {motivo[:80]}' if motivo else ''}")
    uf = compra.get('usuarioFinal') if isinstance(compra.get('usuarioFinal'), dict) else {}
    lineas += ['', 'Datos del usuario final (los pide el mayorista):']
    for etiqueta, valor in (('Empresa', uf.get('empresa') or data.get('empresa')), ('RFC', uf.get('rfc')),
                            ('Contacto', uf.get('contacto') or data.get('contactName')), ('Correo', uf.get('email') or data.get('email')),
                            ('Teléfono', uf.get('telefono') or data.get('phone')), ('Dirección', uf.get('direccion')),
                            ('C.P. fiscal', uf.get('cpFiscal'))):
        if str(valor or '').strip():
            lineas.append(f'• {etiqueta}: {str(valor).strip()[:200]}')
    lineas += ['', 'Si falta un dato (p. ej. la dirección del sitio donde se instalará), pídeselo al cliente.',
               'Entrega del mayorista: ' + (str(compra.get('entrega') or '').strip()[:120] or '—'),
               '', 'Al pedirlo: anota aquí el n.º de pedido del mayorista. Cuando llegue, márcalo en el panel de la tienda como «Llegó a nuestro almacén».',
               '', 'Origen: Tienda en línea.']
    return '\n'.join(lineas)


def _tarea_pedido_manual(opp, cfg, folio, estado, data):
    """Tarea para el vendedor responsable: lo que el mayorista solo vende con datos del
    usuario final (Cisco, Dell, Juniper…) se pide a mano. Una por pedido; se cancela si se cancela."""
    from .models import Tarea
    existente = Tarea.objects.filter(oportunidad=opp, titulo__startswith=TITULO_TAREA_MANUAL).first()
    if estado == 'cancelado':
        if existente and existente.estado not in ('completada', 'cancelada'):
            existente.estado = 'cancelada'
            existente.save(update_fields=['estado'])
        return None
    compra = data.get('compra')
    if existente or not isinstance(compra, dict) or estado == 'confirmado':
        return existente.id if existente else None
    manuales = _lineas_manuales(compra)
    if not manuales:
        return None
    asignado = opp.usuario or _responsable_efectivo(cfg)
    creador = _usuario_crm(compra.get('creador')) or _responsable_efectivo(cfg) or asignado
    if not asignado or not creador:
        return None
    nombre_cliente = (opp.cliente.nombre_empresa if opp.cliente_id else '') or 'Cliente'
    tarea = Tarea.objects.create(
        titulo=f'{TITULO_TAREA_MANUAL} — {nombre_cliente} · Tienda en línea'[:200],
        descripcion=_descripcion_tarea_manual(folio, data, compra, manuales),
        oportunidad=opp, cliente=opp.cliente, creado_por=creador, asignado_a=asignado,
        prioridad='alta', estado='pendiente',
    )
    crear_notificacion(
        usuario_destinatario=asignado, tipo='tarea_asignada', titulo='Pedido manual al mayorista (tienda en línea)',
        mensaje=f'{nombre_cliente} compró en la tienda (pedido {folio}) algo que hay que pedir a mano al mayorista.',
        tarea_id=tarea.id, tarea_titulo=tarea.titulo, oportunidad=opp, usuario_remitente=creador,
    )
    return tarea.id


def _tarea_orden_compra(opp, cfg, folio, estado, data):
    """Tarea para Petriz: generar la orden de compra al mayorista. Una por pedido; se
    actualiza (n.º del mayorista) mientras siga abierta y se cancela si el pedido se cancela."""
    from .models import Tarea
    existente = Tarea.objects.filter(oportunidad=opp, titulo__startswith=TITULO_TAREA_OC).first()
    if estado == 'cancelado':
        if existente and existente.estado not in ('completada', 'cancelada'):
            existente.estado = 'cancelada'
            existente.save(update_fields=['estado'])
        return None
    compra = data.get('compra')
    if not isinstance(compra, dict) or estado == 'confirmado':  # solo ya cobrado
        return existente.id if existente else None
    if existente:
        if existente.estado not in ('completada', 'cancelada'):
            nueva = _descripcion_tarea_oc(folio, data, compra)
            if nueva != existente.descripcion:
                existente.descripcion = nueva
                existente.save(update_fields=['descripcion'])
        return existente.id
    responsable_base = _responsable_efectivo(cfg)
    asignado = _usuario_crm(compra.get('responsable')) or responsable_base
    creador = _usuario_crm(compra.get('creador')) or responsable_base or asignado
    if not creador:
        return None
    nombre_cliente = (opp.cliente.nombre_empresa if opp.cliente_id else '') or 'Cliente'
    tarea = Tarea.objects.create(
        titulo=f'{TITULO_TAREA_OC} — {nombre_cliente} · Tienda en línea'[:200],
        descripcion=_descripcion_tarea_oc(folio, data, compra),
        oportunidad=opp, cliente=opp.cliente, creado_por=creador, asignado_a=asignado,
        prioridad='alta', estado='pendiente',
    )
    if asignado and asignado != creador:
        crear_notificacion(
            usuario_destinatario=asignado, tipo='tarea_asignada', titulo='Solicitud de orden de compra (tienda en línea)',
            mensaje=f'{nombre_cliente} compró en la tienda (pedido {folio}): genera la orden de compra.',
            tarea_id=tarea.id, tarea_titulo=tarea.titulo, oportunidad=opp, usuario_remitente=creador,
        )
    return tarea.id


CARPETA_TIENDA = 'Tienda en línea'
MAX_DOC_TIENDA = 8 * 1024 * 1024


def _bitacora_tienda(opp, cfg, data):
    """Eventos del pedido → conversación de la oportunidad; documentos → su Drive
    (carpeta "Tienda en línea"). Idempotente: no repite mensajes ni archivos."""
    import base64
    from django.core.files.base import ContentFile
    from .models import ArchivoOportunidad, CarpetaOportunidad, MensajeOportunidad
    autor = _usuario_crm(data.get('autor')) or _responsable_efectivo(cfg)
    mensajes = archivos = 0
    docs = data.get('documentos') if isinstance(data.get('documentos'), list) else []
    if docs:
        carpeta, _ = CarpetaOportunidad.objects.get_or_create(
            oportunidad=opp, carpeta_padre=None, nombre=CARPETA_TIENDA, defaults={'creado_por': autor})
        for d in docs[:10]:
            if not isinstance(d, dict):
                continue
            nombre = str(d.get('nombre') or '').strip().replace('/', '_')[:200]
            if not nombre or ArchivoOportunidad.objects.filter(oportunidad=opp, carpeta=carpeta, nombre_original=nombre).exists():
                continue
            try:
                contenido = base64.b64decode(str(d.get('base64') or ''), validate=True)
            except (ValueError, TypeError):
                continue
            if not contenido or len(contenido) > MAX_DOC_TIENDA:
                continue
            ext = nombre.rsplit('.', 1)[-1].lower() if '.' in nombre else ''
            a = ArchivoOportunidad(
                nombre_original=nombre, oportunidad=opp, carpeta=carpeta, subido_por=autor,
                tipo_archivo='pdf' if ext == 'pdf' else 'documento', tamaño=len(contenido), extension=ext[:10],
                mime_type=str(d.get('mime') or 'application/pdf')[:100],
                # Comprobantes y garantías de la tienda no son PO ni facturas: que el módulo financiero no los lea.
                procesado_financiero=True,
            )
            a.archivo.save(nombre, ContentFile(contenido), save=False)
            a.save()
            archivos += 1
    eventos = data.get('eventos') if isinstance(data.get('eventos'), list) else []
    for ev in eventos[:100]:
        if not isinstance(ev, dict):
            continue
        texto = str(ev.get('texto') or '').strip()[:2000]
        if not texto:
            continue
        texto = f'🛒 Tienda en línea · {texto}'
        if MensajeOportunidad.objects.filter(oportunidad=opp, texto=texto).exists():
            continue
        MensajeOportunidad.objects.create(oportunidad=opp, usuario=autor, texto=texto)
        mensajes += 1
    return {'mensajes': mensajes, 'archivos': archivos}


def _aplicar_etapa(opp, etapa, prob):
    from .models import EtapaPipeline
    ep = EtapaPipeline.objects.filter(pipeline=opp.tipo_negociacion, nombre=etapa).first()
    opp.etapa_corta = etapa
    opp.etapa_completa = etapa
    if ep:
        opp.etapa_color = ep.color
    opp.probabilidad_cierre = prob


def _responsable_para_tienda(request, opp):
    """Quién atiende la venta y su correo (la tienda le manda el aviso por correo)."""
    u = opp.usuario
    datos = {'nombre': (u.get_full_name() or u.username) if u else '', 'email': (u.email or '') if u else ''}
    try:
        url = request.build_absolute_uri(f'/app/home/?open_opp={opp.id}')
    except Exception:
        url = ''
    return {'responsable': datos, 'oportunidad_url': url}


@modulo_activo('leads_web')
@csrf_exempt
def api_etapas_tienda(request):
    """La tienda pregunta en qué etapa va la oportunidad de cada pedido.

        POST /app/api/tienda/etapas/   (Bearer token del sitio)
        Body: {"folios": ["T-000123", ...]}   (máx. 500)
        ->    {"success": true, "etapas": {"T-000123": "En Tránsito", ...}}

    Solo devuelve la etapa que un vendedor confirmó para la tienda (ver
    api_confirmar_etapa_tienda); con eso la tienda mueve el pedido (En
    Tránsito, Equipo Recibido, Entregado) y le avisa al cliente. Solo lectura.
    """
    if request.method != 'POST':
        return JsonResponse({'success': False, 'error': 'POST requerido'}, status=405)
    LeadWebConfig.obtener()
    cfg = _sitio_por_token(_token_del_request(request))
    if not cfg:
        return JsonResponse({'success': False, 'error': 'Token inválido'}, status=401)
    if not cfg.activo:
        return JsonResponse({'success': False, 'error': 'Integración desactivada para este sitio'}, status=503)
    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)
    folios = data.get('folios') if isinstance(data.get('folios'), list) else []
    folios = [str(f).strip()[:60] for f in folios[:500] if str(f or '').strip()]
    from .models import TodoItem
    etapas = {}
    if folios:
        opps = dict(TodoItem.objects
                    .filter(po_number__in=folios, oportunidad__startswith=PREFIJO_VENTA_TIENDA)
                    .values_list('id', 'po_number'))
        # Solo las etapas que un vendedor confirmó: mover la oportunidad por
        # error no le cambia el pedido al cliente ni le manda un correo.
        confirmadas = etapas_confirmadas_tienda(opps.keys())
        for opp_id, folio in opps.items():
            etapas[folio] = confirmadas.get(opp_id, '')
    return JsonResponse({'success': True, 'etapas': etapas})


# ── Confirmación del vendedor antes de mover el pedido en la tienda ──
# Las etapas que la tienda sigue (y con las que le escribe al cliente). Mover la
# oportunidad a una de ellas ya no basta: el vendedor confirma que se le avise
# al cliente, y eso queda como actividad de la oportunidad.
ETAPAS_AVISO_TIENDA = ('En Tránsito', 'Equipo Recibido', 'Entregado')
TITULO_CONFIRMACION_TIENDA = 'Tienda: pedido actualizado'


def es_venta_tienda(opp):
    return bool(opp and (opp.oportunidad or '').startswith(PREFIJO_VENTA_TIENDA) and (opp.po_number or '').strip())


def etapas_confirmadas_tienda(opp_ids):
    """{opp_id: la etapa más avanzada que un vendedor confirmó para la tienda}."""
    from .models import OportunidadActividad
    ids = [i for i in opp_ids]
    res = {}
    if not ids:
        return res
    filas = (OportunidadActividad.objects
             .filter(oportunidad_id__in=ids, tipo='sistema', titulo=TITULO_CONFIRMACION_TIENDA,
                     estado_nuevo__in=ETAPAS_AVISO_TIENDA)
             .values_list('oportunidad_id', 'estado_nuevo'))
    for opp_id, etapa in filas:
        previa = res.get(opp_id)
        if not previa or ETAPAS_AVISO_TIENDA.index(etapa) > ETAPAS_AVISO_TIENDA.index(previa):
            res[opp_id] = etapa
    return res


def info_tienda_oportunidad(opp):
    """Lo que el widget necesita para preguntar o mostrar el botón; None si no es venta de la tienda."""
    if not es_venta_tienda(opp):
        return None
    confirmada = etapas_confirmadas_tienda([opp.id]).get(opp.id, '')
    actual = opp.etapa_corta or ''
    pendiente = (actual in ETAPAS_AVISO_TIENDA and
                 (not confirmada or ETAPAS_AVISO_TIENDA.index(actual) > ETAPAS_AVISO_TIENDA.index(confirmada)))
    return {'folio': opp.po_number.strip(), 'etapa_confirmada': confirmada,
            'pendiente': actual if pendiente else ''}


@login_required
def api_confirmar_etapa_tienda(request, oportunidad_id):
    """El vendedor confirma que la tienda actualice el pedido y le avise al cliente.

        POST /app/api/oportunidad/<id>/tienda/confirmar-etapa/   {"etapa": "En Tránsito"}

    Solo confirma la etapa en la que está la oportunidad ahora. La tienda la
    recoge en su siguiente revisión (cada 5 minutos).
    """
    if request.method != 'POST':
        return JsonResponse({'success': False, 'error': 'POST requerido'}, status=405)
    from .models import TodoItem, OportunidadActividad, MensajeOportunidad
    from .views_crm import puede_ver_oportunidad
    opp = TodoItem.objects.filter(pk=oportunidad_id).first()
    if not opp or not puede_ver_oportunidad(request.user, opp.id):
        return JsonResponse({'success': False, 'error': 'Oportunidad no encontrada'}, status=404)
    if not es_venta_tienda(opp):
        return JsonResponse({'success': False, 'error': 'Esta oportunidad no es una venta de la tienda'}, status=400)
    try:
        etapa = str(json.loads(request.body or '{}').get('etapa') or '').strip()
    except (json.JSONDecodeError, ValueError, AttributeError):
        etapa = ''
    if etapa not in ETAPAS_AVISO_TIENDA:
        return JsonResponse({'success': False, 'error': 'Esa etapa no cambia el pedido en la tienda'}, status=400)
    if (opp.etapa_corta or '') != etapa:
        return JsonResponse({'success': False, 'error': f'La oportunidad ya no está en {etapa}; recarga y vuelve a intentar'}, status=409)
    with transaction.atomic():
        TodoItem.objects.select_for_update().filter(pk=opp.id).first()
        info = info_tienda_oportunidad(opp)
        if info['pendiente'] != etapa:
            return JsonResponse({'success': True, 'ya_estaba': True, 'tienda': info})
        folio = info['folio']
        OportunidadActividad.objects.create(
            oportunidad=opp, tipo='sistema', titulo=TITULO_CONFIRMACION_TIENDA, usuario=request.user,
            descripcion=f'Pedido {folio}: se confirmó «{etapa}» para la tienda y el correo al cliente.',
            estado_anterior=info['etapa_confirmada'] or '', estado_nuevo=etapa)
        nombre = request.user.get_full_name() or request.user.username
        MensajeOportunidad.objects.create(
            oportunidad=opp, usuario=request.user,
            texto=(f'🛒 Tienda en línea · {nombre} confirmó «{etapa}» para el pedido {folio}. '
                   'La tienda lo actualiza en unos minutos y le avisa al cliente por correo.'))
    return JsonResponse({'success': True, 'tienda': info_tienda_oportunidad(opp)})


@modulo_activo('leads_web')
@csrf_exempt
def api_venta_tienda(request):
    if request.method != 'POST':
        return JsonResponse({'success': False, 'error': 'POST requerido'}, status=405)
    LeadWebConfig.obtener()
    cfg = _sitio_por_token(_token_del_request(request))
    if not cfg:
        return JsonResponse({'success': False, 'error': 'Token inválido'}, status=401)
    if not cfg.activo:
        return JsonResponse({'success': False, 'error': 'Integración desactivada para este sitio'}, status=503)
    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'success': False, 'error': 'JSON inválido'}, status=400)

    folio = str(data.get('folio') or '').strip()[:60]
    estado = str(data.get('estado') or '').strip()
    if not folio or estado not in ETAPA_VENTA_TIENDA:
        return JsonResponse({'success': False, 'error': 'Falta el folio o el estado no es válido'}, status=400)
    etapa, prob = ETAPA_VENTA_TIENDA[estado]

    from .models import TodoItem
    from django.utils import timezone
    from decimal import Decimal, InvalidOperation

    try:
        with transaction.atomic():
            opp = (TodoItem.objects.select_for_update()
                   .filter(po_number=folio, oportunidad__startswith=PREFIJO_VENTA_TIENDA).first())
            if opp:
                if opp.etapa_corta != etapa and _etapa_avanza(opp.etapa_corta, etapa):
                    _aplicar_etapa(opp, etapa, prob)
                    opp.save(update_fields=['etapa_corta', 'etapa_completa', 'etapa_color', 'probabilidad_cierre', 'fecha_actualizacion'])
                # El pedido ya se movió en la tienda (y el cliente ya fue avisado): cuenta
                # como confirmado, para que el CRM no le pida al vendedor volver a avisar.
                if etapa in ETAPAS_AVISO_TIENDA and opp.usuario_id:
                    from .models import OportunidadActividad
                    previa = etapas_confirmadas_tienda([opp.id]).get(opp.id, '')
                    if not previa or ETAPAS_AVISO_TIENDA.index(etapa) > ETAPAS_AVISO_TIENDA.index(previa):
                        OportunidadActividad.objects.create(
                            oportunidad=opp, tipo='sistema', titulo=TITULO_CONFIRMACION_TIENDA, usuario=opp.usuario,
                            descripcion=f'Pedido {folio}: la tienda lo movió a «{etapa}» y avisó al cliente.',
                            estado_anterior=previa, estado_nuevo=etapa)
                tarea_id = _tarea_factura(opp, cfg, folio, estado, data)
                tarea_oc_id = _tarea_orden_compra(opp, cfg, folio, estado, data)
                tarea_manual_id = _tarea_pedido_manual(opp, cfg, folio, estado, data)
                bitacora = _bitacora_tienda(opp, cfg, data)
                return JsonResponse({'success': True, 'oportunidad_id': opp.id, 'nuevo': False, 'etapa': etapa,
                                     'tarea_factura_id': tarea_id, 'tarea_oc_id': tarea_oc_id,
                                     'tarea_manual_id': tarea_manual_id, **bitacora, **_responsable_para_tienda(request, opp)})

            if estado == 'cancelado':
                # Cancelado antes de llegar al CRM (p. ej. nunca se pagó): no se crea nada.
                return JsonResponse({'success': True, 'ignorado': True})

            responsable = _responsable_efectivo(cfg)
            if not responsable:
                return JsonResponse({'success': False, 'error': 'No hay responsable configurado'}, status=500)

            empresa = str(data.get('empresa') or data.get('company') or '').strip()[:200]
            factura_rfc = (data.get('factura') or {}).get('rfc', '') if isinstance(data.get('factura'), dict) else ''
            nombre_contacto = str(data.get('contactName') or '').strip()[:200]
            email = str(data.get('email') or '').strip()[:254]
            telefono = str(data.get('phone') or '').strip()[:30]
            nombre_cliente = empresa or nombre_contacto or email or 'Cliente de la tienda en línea'
            # Empresa de la tienda ligada a un cliente y un vendedor del CRM: no se adivina.
            cliente_vinc, vendedor_vinc = _vinculo_tienda(data)
            if cliente_vinc:
                cliente, motivo_cliente = cliente_vinc, 'vínculo de la tienda'
            else:
                cliente, motivo_cliente = _buscar_cliente_existente(empresa, email, factura_rfc, nombre_contacto)
            nota_cliente = ''
            if vendedor_vinc:
                responsable = vendedor_vinc
                quien = f'Cliente en el CRM: {cliente.nombre_empresa} (por {motivo_cliente})' if cliente else 'Cliente nuevo en el CRM'
                nota_cliente = f'{quien}; vendedor ligado en la tienda: {_nombre_usuario(vendedor_vinc)}.'
            elif cliente:
                dueno, por_que = _responsable_de_cliente(cliente)
                if dueno:
                    responsable = dueno
                    nota_cliente = f'Cliente existente en el CRM: {cliente.nombre_empresa} (encontrado por {motivo_cliente}; asignado a {dueno.get_full_name() or dueno.username} por {por_que}).'
            if cliente:
                nombre_cliente = cliente.nombre_empresa
            if not cliente:
                cliente = Cliente.objects.create(
                    nombre_empresa=nombre_cliente, contacto_principal=nombre_contacto or None,
                    telefono=telefono or None, email=email or None, asignado_a=responsable,
                )
            contacto = None
            if email:
                contacto = Contacto.objects.filter(cliente=cliente, email__iexact=email).first()
            if not contacto and (nombre_contacto or email):
                contacto = Contacto.objects.create(nombre=nombre_contacto or email, email=email, telefono=telefono, cliente=cliente)

            try:
                monto = Decimal(str(data.get('subtotal') or '0')).quantize(Decimal('0.01'))
            except (InvalidOperation, ValueError):
                monto = Decimal('0.00')
            hoy = timezone.localdate()
            opp = TodoItem(
                usuario=responsable,
                oportunidad=f'{PREFIJO_VENTA_TIENDA}{folio}'[:200],
                cliente=cliente,
                contacto=contacto,
                monto=monto,
                mes_cierre=f'{hoy.month:02d}',
                anio_cierre=hoy.year,
                tipo_negociacion='runrate',
                comentarios=_comentarios_venta(data) + (f'\n\n{nota_cliente}' if nota_cliente else ''),
                po_number=folio,
            )
            _aplicar_etapa(opp, etapa, prob)

            # ¿Venía de una cotización de la tienda? Se liga a ese prospecto y se cierra como ganado.
            # Primero la del mismo correo; si no, la más reciente del mismo cliente del CRM (otro correo
            # de la misma empresa). Solo cotizaciones abiertas: nunca se reabre ni se duplica.
            prospecto = None
            abiertas = (LeadWeb.objects.filter(sitio=cfg, fuente='quote', prospecto__isnull=False)
                        .exclude(prospecto__etapa__in=['cerrado_ganado', 'cerrado_perdido'])
                        .select_related('prospecto').order_by('-id'))
            lead = abiertas.filter(email__iexact=email).first() if email else None
            por_cliente = False
            if not lead:
                lead = abiertas.filter(prospecto__cliente=cliente).first()
                por_cliente = bool(lead)
            prospecto = lead.prospecto if lead else None
            if prospecto and por_cliente:
                opp.comentarios += (f'\n\nSe ligó a la cotización "{prospecto.nombre}" del mismo cliente '
                                    f'(la cotizó {lead.email or "otro contacto"}).')
            if prospecto:
                opp.prospecto_origen_directo = prospecto
            opp.save()
            if prospecto:
                prospecto.oportunidad_creada = opp
                prospecto.etapa = 'cerrado_ganado'
                prospecto.save(update_fields=['oportunidad_creada', 'etapa', 'fecha_actualizacion'])
            tarea_id = _tarea_factura(opp, cfg, folio, estado, data)
            tarea_oc_id = _tarea_orden_compra(opp, cfg, folio, estado, data)
            tarea_manual_id = _tarea_pedido_manual(opp, cfg, folio, estado, data)
            bitacora = _bitacora_tienda(opp, cfg, data)

            try:
                Notificacion.objects.create(
                    usuario_destinatario=responsable, tipo='sistema',
                    titulo='Venta en la tienda en línea',
                    mensaje=f'{nombre_cliente} compró en la tienda (pedido {folio}, ${monto:,.2f} sin IVA). Ya está en tus oportunidades.',
                    oportunidad=opp,
                )
            except Exception as e:
                logger.warning(f'[tienda-venta] No se pudo notificar: {e}')
    except Exception as e:
        logger.error(f'[tienda-venta] Error con el pedido {folio}: {e}')
        return JsonResponse({'success': False, 'error': 'Error interno al registrar la venta'}, status=500)

    return JsonResponse({'success': True, 'oportunidad_id': opp.id, 'nuevo': True, 'etapa': etapa,
                         'prospecto_id': prospecto.id if prospecto else None, 'tarea_factura_id': tarea_id, 'tarea_oc_id': tarea_oc_id,
                         'tarea_manual_id': tarea_manual_id, **bitacora, **_responsable_para_tienda(request, opp)})
