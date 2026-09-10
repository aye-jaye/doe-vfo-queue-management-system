"""
app.py  –  Flask + MariaDB (PyMySQL) backend
"""

import os
import pymysql
import pymysql.cursors
from flask import Flask, jsonify, request, send_from_directory, session
from flask_cors import CORS
from datetime import date, datetime, timezone, timedelta
MANILA_TZ = timezone(timedelta(hours=8))
import traceback
from passlib.hash import django_pbkdf2_sha256 
from flask.json.provider import DefaultJSONProvider
import datetime as _dt 

# Load .env file if present (pip install python-dotenv)
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass


app = Flask(__name__, static_folder='.')
app.secret_key = os.environ.get('SECRET_KEY', '') 
CORS(app)

class ISODateJSONProvider(DefaultJSONProvider):
    def default(self, obj):
        if isinstance(obj, (_dt.datetime, _dt.date)):
            return obj.isoformat()
        return super().default(obj)

app.json = ISODateJSONProvider(app)

# ── DB CONFIG ──────────────────────────────────────────────────────────────────
DB_CONFIG = {
    'host':            os.environ.get('DB_HOST',     ''),
    'user':            os.environ.get('DB_USER',     ''),
    'password':        os.environ.get('DB_PASSWORD', ''),
    'database':        os.environ.get('DB_NAME',     'dms_db'),
    'cursorclass':     pymysql.cursors.DictCursor,
    'charset':         'utf8mb4',
    'auth_plugin_map': {'auth_gssapi_client': None},
}

from dbutils.pooled_db import PooledDB

pool = PooledDB(
    creator=pymysql,
    maxconnections=40,
    mincached=5,
    **DB_CONFIG
)

def get_db():
    conn = pool.connection()
    with conn.cursor() as cur:
        cur.execute("SET time_zone = '+08:00'")
    return conn

def fmt_time(t):
    """Format a MariaDB TIME (timedelta) as HH:MM:SS."""
    if not t:
        return '—'
    total = int(t.total_seconds())
    h     = total // 3600
    m     = (total % 3600) // 60
    s     = total % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


import contextlib

@contextlib.contextmanager
def queue_lock(cur, name='queue_assign', timeout=10):
    """Serializes queue assignments so concurrent requests can't race the rotation."""
    cur.execute("SELECT GET_LOCK(%s, %s) AS got", (name, timeout))
    got = cur.fetchone()['got']
    if not got:
        raise RuntimeError('Could not acquire queue lock — try again')
    try:
        yield
    finally:
        cur.execute("SELECT RELEASE_LOCK(%s)", (name,))

def pick_next_staff(cur, service_id=None):
    """
    Round-robin via 'last assigned' reference point.
    - Pulls all non-absent staff (division='eimd'), ordered by id.
    - Finds who was served_by_id most recently (today only, excluding rce).
    - Starts checking from the staff right after that person in the list,
      wrapping around.
    - RCE priority: COC + rce free → assign rce directly.
    - RCE skip: non-COC or rce busy → rce excluded from round-robin.
    Returns assigned_staff_row or None.
    """
    cur.execute("""
        SELECT au.id, au.username AS initials
        FROM auth_user au
        JOIN accounts_userdata ud ON ud.user_id = au.id
        WHERE ud.division = 'eimd' AND ud.is_absent = 0
        ORDER BY au.id
    """)
    available = cur.fetchall()
    if not available:
        return None

    COC_SERVICE_ID = 1
    RCE_USER_ID    = 3

    # Find the most recently assigned staff member today (excluding rce)
    cur.execute("""
        SELECT served_by_id
        FROM srf_servicerequest
        WHERE served_by_id IS NOT NULL
        AND served_by_id != %s
        ORDER BY id DESC
        LIMIT 1
    """, (RCE_USER_ID,))

    last_row         = cur.fetchone()
    last_assigned_id = last_row['served_by_id'] if last_row else None

    n     = len(available)
    start = 0
    if last_assigned_id is not None:
        idx = next((i for i, s in enumerate(available) if s['id'] == last_assigned_id), None)
        if idx is not None:
            start = (idx + 1) % n

    # Check if rce is currently busy (has any serving/waiting ticket today)
    cur.execute("""
    SELECT COUNT(*) AS cnt
    FROM srf_servicerequest
    WHERE status IN ('serving', 'waiting')
      AND served_by_id = %s
      AND DATE(date_log) = CURDATE()
    """, (RCE_USER_ID,))

    row = cur.fetchone()


    rce_busy = row["cnt"] > 0
    
    rce      = next((s for s in available if s['id'] == RCE_USER_ID), None)

    # COC + rce free → assign directly to rce (priority)

    if service_id == COC_SERVICE_ID and rce and not rce_busy:
        return rce

    # Round-robin — skip rce if non-COC or rce is busy

    for step in range(n):
        candidate = available[(start + step) % n]

        print(
            "Candidate:",
            candidate["id"],
            candidate["initials"]
        )

        if candidate["id"] == RCE_USER_ID and (service_id != COC_SERVICE_ID or rce_busy):
            print("Skipping RCE")
            continue

        print("Assigning:", candidate["id"])
        return candidate

    return None


# ── FRONTEND ───────────────────────────────────────────────────────────────────

@app.route('/')
def index():
    return send_from_directory('.', 'index.html')

@app.route('/display')
def display():
    return send_from_directory('.', 'display.html')

@app.route('/<path:filename>')
def static_files(filename):
    if filename.startswith('api/'):
        from flask import abort
        abort(404)
    return send_from_directory('.', filename)


# ── ESTABLISHMENTS ─────────────────────────────────────────────────────────────

@app.route('/api/establishments', methods=['GET'])
def get_establishments():
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT id, bus_name AS business,
                       CONCAT_WS(' ', NULLIF(TRIM(fname),''), NULLIF(TRIM(lname),'')) AS dealer
                FROM srf_servicerequest
                ORDER BY bus_name
            """)
            return jsonify(cur.fetchall())
    finally:
        conn.close()
'''
@app.route('/api/establishments', methods=['POST'])
def add_establishment():
    data     = request.json or {}
    business = (data.get('business') or '').strip()
    dealer   = (data.get('dealer')   or '').strip()
    if not business:
        return jsonify({'error': 'Business name is required'}), 400
    conn = get_db()
    try:
        with conn.cursor() as cur:
            # Check which columns exist so we only insert what's there
            cur.execute("SHOW COLUMNS FROM srf_servicerequest")
            cols = {r['Field'] for r in cur.fetchall()}

            fields = ['bus_name']
            values = [business]

            if 'fname' in cols:
                fields.append('fname')
                values.append(dealer)
            if 'lname' in cols:
                fields.append('lname')
                values.append('')

            nullable_defaults = {
                'accepted':           0,
                'entertained_by_id':  None,
                'served_by_id':       None,
                'service_availed_id': None,
                'doc_sn_id':          None,
            }
            for col, val in nullable_defaults.items():
                if col in cols:
                    fields.append(col)
                    values.append(val)

            # Lock to prevent duplicate ID race condition
            cur.execute("SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM srf_servicerequest FOR UPDATE")
            next_id = cur.fetchone()['next_id']

            fields.insert(0, 'id')
            values.insert(0, next_id)
            placeholders = ', '.join(['%s'] * len(fields))
            col_str      = ', '.join(fields)

            cur.execute(
                f"INSERT INTO srf_servicerequest ({col_str}) VALUES ({placeholders})",
                values
            )
            new_id = next_id
        conn.commit()
        return jsonify({'id': new_id, 'business': business, 'dealer': dealer})
    except Exception as e:
        conn.rollback()
        return jsonify({'error': str(e)}), 500
    finally:
        conn.close()
'''
# ── STAFF ──────────────────────────────────────────────────────────────────────

@app.route('/api/staff', methods=['GET'])
def get_staff():
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    au.id, 
                    au.username,
                    ud.is_absent,
                    COUNT(sr.id) AS served
                FROM auth_user au
                JOIN accounts_userdata ud ON ud.user_id = au.id
                LEFT JOIN srf_servicerequest sr 
                    ON sr.served_by_id = au.id
                    AND sr.status = 'done'
                    AND DATE(sr.entertained_on) = CURDATE()
                WHERE ud.division = 'eimd'
                GROUP BY au.id, au.username, ud.is_absent
                ORDER BY au.id
            """)
            rows = cur.fetchall()
        for r in rows:
            r['is_absent'] = bool(r['is_absent'])
        return jsonify(rows)
    finally:
        conn.close()

@app.route('/api/services', methods=['GET'])
def get_services():
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT id, title, description
                FROM process_flow_service
                WHERE division = 'eimd'
                ORDER BY id
            """)
            return jsonify(cur.fetchall())
    finally:
        conn.close()

@app.route('/api/staff/<int:staff_id>/toggle', methods=['PUT'])
def toggle_staff(staff_id):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT is_absent FROM accounts_userdata WHERE user_id = %s AND division = 'eimd'",
                (staff_id,)
            )
            row = cur.fetchone()
            if not row:
                return jsonify({'error': 'Not found'}), 404
            new_val = 0 if row['is_absent'] else 1
            cur.execute(
                "UPDATE accounts_userdata SET is_absent = %s WHERE user_id = %s AND division = 'eimd'",
                (new_val, staff_id)
            )
        conn.commit()
        return jsonify({'is_absent': bool(new_val)})
    finally:
        conn.close()

# ── AUTH ───────────────────────────────────────────────────────────────────────

@app.route('/login')
def login_page():
    return send_from_directory('.', 'login.html')

@app.route('/api/login', methods=['POST'])
def login():
    data     = request.get_json() or {}
    username = (data.get('username') or '').strip()
    password = (data.get('password') or '').strip()
    if not username or not password:
        return jsonify({'error': 'Username and password required'}), 400
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT au.id, au.username, au.password, au.is_superuser
                FROM auth_user au
                WHERE au.username = %s
                LIMIT 1
            """, (username,))
            user = cur.fetchone()
        if not user:
            return jsonify({'error': 'Invalid username or password'}), 401
        try:
            valid = django_pbkdf2_sha256.verify(password, user['password'])
        except Exception:
            valid = False
        if not valid:
            return jsonify({'error': 'Invalid username or password'}), 401
        session['user_id']      = user['id']
        session['username']     = user['username']
        session['is_superuser'] = bool(user['is_superuser'])
        return jsonify({
            'id':           user['id'],
            'username':     user['username'],
            'is_superuser': bool(user['is_superuser']),
        })
    finally:
        conn.close()

@app.route('/evaluate')
def evaluate_page():
    return send_from_directory('.', 'evaluate.html')

@app.route('/api/logout', methods=['POST'])
def logout():
    session.clear()
    return jsonify({'ok': True})


@app.route('/api/me', methods=['GET'])
def me():
    if 'user_id' not in session:
        return jsonify({'error': 'Not logged in'}), 401
    return jsonify({
        'id':           session['user_id'],
        'username':     session['username'],
        'is_superuser': session['is_superuser'],
    })

@app.route('/api/queue/<int:ticket_id>/applicant-summary', methods=['GET'])
def applicant_summary(ticket_id):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT bus_name, visitor_fname, visitor_lname FROM srf_servicerequest WHERE id=%s",
                (ticket_id,)
            )
            row = cur.fetchone()
            if not row:
                return jsonify({'error': 'Not found'}), 404

            bus_name = row['bus_name'] or ''
            cur.execute("""
                SELECT
                    COUNT(*)                AS total_visits,
                    MIN(date_log)           AS first_visit,
                    MAX(date_log)           AS last_visit,
                    SUM(accepted = 1)       AS approved,
                    SUM(accepted = 0)       AS rejected,
                    SUM(accepted IS NULL)   AS pending
                FROM srf_servicerequest
                WHERE bus_name = %s
                AND status IS NOT NULL
                AND served_by_id IS NOT NULL
            """, (bus_name,))
            summary = cur.fetchone()

        return jsonify(summary)
    finally:
        conn.close()


@app.route('/api/queue/<int:ticket_id>/related', methods=['GET'])
def related_applications(ticket_id):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT bus_name FROM srf_servicerequest WHERE id=%s",
                (ticket_id,)
            )
            row = cur.fetchone()
            if not row:
                return jsonify([]), 200

            bus_name = row['bus_name'] or ''
            cur.execute("""
                SELECT
                    q.id,
                    q.date_log,
                    q.status,
                    q.accepted,
                    q.doc_sn_id,
                    q.remarks                   AS notes,
                    pf.description              AS service,
                    ua.username                 AS processor
                FROM srf_servicerequest q
                LEFT JOIN process_flow_service pf ON pf.id = q.service_availed_id
                LEFT JOIN auth_user ua             ON ua.id = q.served_by_id
                WHERE q.bus_name = %s AND q.id != %s
                AND q.status IS NOT NULL
                AND q.served_by_id IS NOT NULL
                ORDER BY q.date_log DESC
                LIMIT 20
            """, (bus_name, ticket_id))
            rows = cur.fetchall()

        return jsonify(rows)
    finally:
        conn.close() 

@app.route('/api/config', methods=['GET'])
def get_config():
    return jsonify({
        'staff_pin':   os.environ.get('STAFF_PIN', ''),
        'tracker_pin': os.environ.get('TRACKER_PIN', '')
    })


# ── QUEUE ──────────────────────────────────────────────────────────────────────
#FETCH ALL QUEUE DATA FROM DATABASE NOT YET SERVED OR SERVING
@app.route('/api/queue', methods=['GET'])
def get_queue():
    #today = date.today()
    #today = date(2026, 6, 22)
    conn  = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE srf_servicerequest
                SET status = 'done',
                    date_served       = COALESCE(date_served, NOW()),
                    entertained_by_id = COALESCE(entertained_by_id, served_by_id),
                    entertained_on    = COALESCE(entertained_on, NOW())
                WHERE accepted IS NOT NULL
                AND (status != 'done' OR entertained_by_id IS NULL)
            """)
            conn.commit()

            cur.execute("""
                SELECT 
                    q.id,
                    q.bus_name,
                    sa.description AS service_description,
                    sa.title AS service_title,
                    q.email,
                    q.mobile,
                    q.addr_txt,
                    q.addr_street,
                    q.classification,
                    q.status,
                    q.date_log,
                    q.remarks AS notes,
                    ua.username as staff_initials,

                    CONCAT_WS(' ', NULLIF(TRIM(q.visitor_fname),''), NULLIF(TRIM(q.visitor_lname),'')) AS visitor,
                    q.bus_name AS estab,
                    CONCAT_WS(' ', NULLIF(TRIM(q.fname),''), NULLIF(TRIM(q.lname),'')) AS owner,

                    -- Raw split fields — needed so the Evaluate screen can edit
                    -- first/last name separately instead of the combined string above.
                    q.fname          AS owner_fname,
                    q.lname          AS owner_lname,
                    q.visitor_fname  AS visitor_fname,
                    q.visitor_lname  AS visitor_lname,
                    q.detail1       AS brand,
                    q.service_availed_id,
                    q.accepted,
                    q.classification AS classification  
                   
                FROM   srf_servicerequest q
                LEFT JOIN process_flow_service sa
                    ON sa.id = q.service_availed_id
                LEFT JOIN auth_user ua
                    ON ua.id = q.served_by_id
                WHERE q.status IN ('waiting', 'serving')
                OR (q.status = 'done' AND DATE(q.date_served) = CURDATE())
                ORDER BY q.id
            """)
            rows = cur.fetchall()

        queue = []

        '''for r in rows:
            entry = {
                'ticket':              r['ticket'],
                'name':                r['name'],
                'service':             r['service'],
                'estab_id':            r['estab_id'],
                # Live name from srf_servicerequest; fall back to snapshot if JOIN is null
                'estab':               r['estab'] or '',
                'owner':               r['owner'] or '',
                'email':               r['email'],
                'mobile':              r['mobile'],
                'address':             r['address'],
                'status':              r['status'],
                'notes':               r['notes'],
                'signature':           r['signature'],
                'date':                str(r['date_log']) if r['date_log'] else None,
                # Prefer proper TIME column; fall back to legacy time_str
                'time':                str(r['time_log']) if r['time_log'] else r['time_str'],
                #'staff':               {'id': r['staff_id'], 'initials': r['staff_initials']} if r['staff_id'] else None,
            }
            queue.append(entry)
        '''
        return jsonify({'queue': rows, 'ticketCounter': 0,
                        'nextAssignIndex': 0})
    finally:
        conn.close()


# ── SINGLE TICKET (any date — not limited to today) ────────────────────────────
# Added for evaluate.html: GET /api/queue only returns today's rows, so clicking
# a link to an older ticket (e.g. from Related SRF Applications) had nowhere to
# fetch that ticket's data from. This mirrors the same SELECT as GET /api/queue,
# just scoped to one id with no status/date filter.
@app.route('/api/queue/<int:id>', methods=['GET'])
def get_queue_ticket(id):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    q.id,
                    q.bus_name,
                    sa.description AS service_description,
                    sa.title AS service_title,
                    q.email,
                    q.mobile,
                    q.addr_txt,
                    q.status,
                    q.date_log,
                    q.remarks AS notes,
                    ua.username as staff_initials,
                    

                    CONCAT_WS(' ', NULLIF(TRIM(q.visitor_fname),''), NULLIF(TRIM(q.visitor_lname),'')) AS visitor,
                    q.bus_name AS estab,
                    CONCAT_WS(' ', NULLIF(TRIM(q.fname),''), NULLIF(TRIM(q.lname),'')) AS owner,

                    q.fname          AS owner_fname,
                    q.lname          AS owner_lname,
                    q.visitor_fname  AS visitor_fname,
                    q.visitor_lname  AS visitor_lname,
                    q.detail1        AS brand,
                    q.service_availed_id AS service_availed_id,
                    q.accepted,
                    q.classification AS classification
                    
                FROM   srf_servicerequest q
                LEFT JOIN process_flow_service sa ON sa.id = q.service_availed_id
                LEFT JOIN auth_user ua             ON ua.id = q.served_by_id
                WHERE q.id = %s
            """, (id,))
            row = cur.fetchone()
            if not row:
                return jsonify({'error': 'Not found'}), 404
            return jsonify(row)
    finally:
        conn.close()


# ── EDIT APPLICATION DETAILS (evaluate.html "Save Changes") ────────────────────
# Only these columns are editable from the Evaluate screen. Service is
# deliberately excluded for now — changing it needs a services-list endpoint
# (process_flow_service has no GET route yet) so a dropdown can be built first.
_QUEUE_DETAIL_FIELDS = {
    'bus_name':      'bus_name',
    'addr_txt':      'addr_txt',
    'addr_street':   'addr_street',
    'email':         'email',
    'mobile':        'mobile',
    'owner_fname':   'fname',
    'owner_lname':   'lname',
    'visitor_fname': 'visitor_fname',
    'visitor_lname': 'visitor_lname',
    'brand':         'detail1',
    'classification': 'classification', 
    'service_availed_id': 'service_availed_id',
}

@app.route('/api/queue/<int:id>/details', methods=['PUT'])
def update_queue_details(id):
    data = request.json or {}

    print("Incoming JSON:", data)
   

    updates = {_QUEUE_DETAIL_FIELDS[k]: v for k, v in data.items() if k in _QUEUE_DETAIL_FIELDS}
    # Skip empty classification — NOT NULL column
    print("Updates:", updates)
    
    if 'classification' in updates and not updates['classification']:
        del updates['classification']
    # Convert service_availed_id to int, skip if empty
    if 'service_availed_id' in updates:
        try:
            updates['service_availed_id'] = int(updates['service_availed_id'])
        except (TypeError, ValueError):
            del updates['service_availed_id']
    if not updates:
        return jsonify({'error': 'No valid fields to update'}), 400

    set_clause = ', '.join(f"{col} = %s" for col in updates)
    values     = list(updates.values()) + [id]

    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(f"UPDATE srf_servicerequest SET {set_clause} WHERE id = %s", values)
            
            
        conn.commit()
        return jsonify({'ok': True, 'updated': list(updates.keys())})
    except Exception as e:
        conn.rollback()
        return jsonify({'error': str(e)}), 500
    finally:
        conn.close()

@app.route('/api/add_to_queue/<int:ticket>', methods=['GET'])
def add_to_queue(ticket):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            with queue_lock(cur):

                # Idempotency guard — if this ticket already went through
                # round-robin before, don't re-run it (prevents external
                # re-saves/edits from resetting status back to waiting/serving)
                cur.execute(
                    "SELECT served_by_id, status, accepted FROM srf_servicerequest WHERE id=%s",
                    (ticket,)
                )
                existing = cur.fetchone()
                if not existing:
                    return jsonify({'error': 'Ticket not found'}), 404
                if existing['served_by_id'] is not None or existing['accepted'] is not None:
                    return jsonify({
                        'auto_status':    existing['status'],
                        'next_staff':     existing['served_by_id'],
                        'already_queued': True,
                    })

                # Check if service belongs to EIMD division
                cur.execute("""
                    SELECT pf.division
                    FROM srf_servicerequest sr
                    JOIN process_flow_service pf ON pf.id = sr.service_availed_id
                    WHERE sr.id = %s
                """, (ticket,))
                service_row = cur.fetchone()
                is_eimd = service_row is not None and service_row['division'].lower() == 'eimd'

                auto_status   = 'waiting'
                next_staff    = None
                next_initials = None

                if not is_eimd:
                    # Non-EIMD — remove from queue entirely
                    cur.execute(
                        "UPDATE srf_servicerequest SET served_by_id=NULL, status='not_queued' WHERE id=%s",
                        (ticket,)
                    )
                else:
                    # EIMD — run round-robin via pick_next_staff
                    cur.execute(
                        "SELECT service_availed_id FROM srf_servicerequest WHERE id=%s",
                        (ticket,)
                    )
                    svc_row    = cur.fetchone()
                    service_id = svc_row['service_availed_id'] if svc_row else None

                    assigned      = pick_next_staff(cur, service_id=service_id)
                    next_staff    = assigned['id']       if assigned else None
                    next_initials = assigned['initials'] if assigned else None

                    cur.execute(
                        "UPDATE srf_servicerequest SET served_by_id=%s, status='waiting' WHERE id=%s",
                        (next_staff, ticket)
                    )
                    cur.execute("""
                        SELECT id, served_by_id, status
                        FROM srf_servicerequest
                        WHERE id=%s
                    """, (ticket,))

                    print("AFTER UPDATE:", cur.fetchone())
                    auto_status = 'waiting'

            conn.commit()
            return jsonify({    
                'auto_status':    auto_status,
                'next_staff':     next_staff,
                'staff_initials': next_initials,
                'is_eimd':        is_eimd,
            })
    except Exception as e:
        conn.rollback()
        tb = traceback.format_exc()
        print("=== ADD TO QUEUE ERROR ===")
        print(tb)
        return jsonify({'error': str(e), 'traceback': tb}), 500
    finally:
        conn.close()

@app.route('/api/queue/<int:id>/assign', methods=['PUT'])
def assign_processor(id):
    data     = request.get_json() or {}
    initials = data.get('initials', '')
    conn     = get_db()
    try:
        with conn.cursor() as cur:
            if initials:
                cur.execute("SELECT id FROM auth_user WHERE username = %s", (initials,))
                row      = cur.fetchone()
                staff_id = row['id'] if row else None
            else:
                staff_id = None
            cur.execute(
                "UPDATE srf_servicerequest SET served_by_id=%s WHERE id=%s",
                (staff_id, id)
            )
        conn.commit()
        return jsonify({'ok': True})
    finally:
        conn.close()

@app.route('/api/queue/<int:ticket>/serve', methods=['PUT'])
def serve_ticket(ticket):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            # Check global serving cap
            cur.execute(
                "SELECT COUNT(*) AS cnt FROM srf_servicerequest "
                "WHERE status = 'serving'"
            )
            serving_count = cur.fetchone()['cnt']
            cur.execute(
                "SELECT accepted FROM srf_servicerequest WHERE id=%s", (ticket,)
            )
            row = cur.fetchone()
            if row and row['accepted'] is not None:
                return jsonify({'error': 'This ticket already has a decision and is considered done.'}), 400
            
    

            if serving_count >= 100:
                return jsonify({'error': 'Maximum of 100 clients being served at a time.'}), 400

            # Get the assigned processor for this ticket
            cur.execute(
                "SELECT served_by_id FROM srf_servicerequest WHERE id=%s",
                (ticket,)
            )
            ticket_row = cur.fetchone()
            assigned_staff = ticket_row['served_by_id'] if ticket_row else None

            # Refuse to serve a ticket with no processor assigned
            if not assigned_staff:
                return jsonify({
                    'error': 'This ticket has no processor assigned. Please assign one before serving.'
                }), 400

            # Check if assigned processor is already serving someone else
            if assigned_staff:
                cur.execute(
                    "SELECT COUNT(*) AS cnt FROM srf_servicerequest "
                    "WHERE status = 'serving' AND served_by_id = %s",
                    (assigned_staff,)
                )
                '''already_serving = cur.fetchone()['cnt']
                if already_serving > 0:                  #serving count > 0  
                    return jsonify({                     #means the assigned processor is already serving another client.
                        'error': 'Assigned processor is currently serving another client.'
                    }), 400'''

            cur.execute(
                "UPDATE srf_servicerequest SET status='serving', date_served=NOW() WHERE id=%s",
                (ticket,)
            )
        conn.commit()
        return jsonify({'ok': True})
    finally:
        conn.close()
        

@app.route('/api/queue/<int:ticket>/done', methods=['PUT'])
def done_ticket(ticket):
    data     = request.get_json() or {}
    accepted = data.get('accepted', None)
    remarks  = data.get('remarks',  None)

    conn = get_db()
    try:
        with conn.cursor() as cur:

            # Get the current served_by_id to copy into entertained_by_id
            cur.execute(
                "SELECT served_by_id FROM srf_servicerequest WHERE id=%s",
                (ticket,)
            )
            row = cur.fetchone()
            served_by = row['served_by_id'] if row else None

            # Build dynamic SET clause
            fields = [
                "status='done'",
                "date_served=NOW()",
                "entertained_by_id=%s",
                "entertained_on=NOW()",
            ]
            values = [served_by]

            if accepted is not None:
                fields.append("accepted=%s")
                values.append(accepted)

            if remarks is not None:
                fields.append("remarks=%s")
                values.append(remarks)

            values.append(ticket)
            cur.execute(
                f"UPDATE srf_servicerequest SET {', '.join(fields)} WHERE id=%s",
                values
            )

            # No auto-promotion — processors manually click Serve
            next_pending = None

        conn.commit()
        return jsonify({'ok': True, 'next_pending': next_pending})
    except Exception as e:
        conn.rollback()
        tb = traceback.format_exc()
        print("=== DONE TICKET ERROR ===")
        print(tb)
        return jsonify({'error': str(e), 'traceback': tb}), 500
    finally:
        conn.close()

@app.route('/api/queue/<ticket>/notes', methods=['PUT'])
def update_notes(ticket):
    data  = request.json or {}
    notes = data.get('notes', '')
    conn  = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("UPDATE srf_servicerequest SET remarks=%s WHERE id=%s", (notes, ticket))
        conn.commit()
        return jsonify({'ok': True})
    finally:
        conn.close()
'''
@app.route('/api/queue/reset', methods=['DELETE'])
def reset_queue():
    today = date.today().isoformat()
    conn  = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM srf_servicerequest WHERE date_added=%s", (today,))
            # counter column is no longer used for ticket generation (tickets = srf_servicerequest id)
            cur.execute("UPDATE staff SET served=0")
        conn.commit()
        return jsonify({'ok': True})
    finally:
        conn.close()
'''

# ── TRACKER ────────────────────────────────────────────────────────────────────

@app.route('/api/tracker/summary', methods=['GET'])
def tracker_summary():
    date_from = request.args.get('from',     date.today().isoformat())
    date_to   = request.args.get('to',       date.today().isoformat())
    decision  = request.args.get('decision', '')

    decision_clause = (
        "AND q.accepted IS NULL" if decision == 'pending'  else
        "AND q.accepted = 1"     if decision == 'accepted' else
        "AND q.accepted = 0"     if decision == 'rejected' else
        ""
    )
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT
                    COUNT(*)                          AS total_transactions,
                    COUNT(DISTINCT q.bus_name)        AS unique_establishments,
                    SUM(q.status = 'done')            AS completed,
                    COUNT(DISTINCT q.served_by_id)    AS processors_active
                FROM srf_servicerequest q
                WHERE DATE(q.date_log) BETWEEN %s AND %s
                AND q.service_availed_id IN (
                    SELECT id FROM process_flow_service WHERE division = 'eimd'
                )
                {decision_clause}
            """, (date_from, date_to))
            return jsonify(cur.fetchone())
    finally:
        conn.close()


@app.route('/api/tracker/establishments', methods=['GET'])
def tracker_establishments():
    date_from = request.args.get('from',     date.today().isoformat())
    date_to   = request.args.get('to',       date.today().isoformat())
    decision  = request.args.get('decision', '')

    decision_clause = (
        "AND q.accepted IS NULL" if decision == 'pending'  else
        "AND q.accepted = 1"     if decision == 'accepted' else
        "AND q.accepted = 0"     if decision == 'rejected' else
        ""
    )
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT
                    q.id,
                    q.bus_name                  AS estab_name,
                    CONCAT_WS(' ', NULLIF(TRIM(q.fname),''), NULLIF(TRIM(q.lname),'')) AS dealer,
                    CONCAT_WS(' ', NULLIF(TRIM(q.visitor_fname),''), NULLIF(TRIM(q.visitor_lname),'')) AS client_name,
                    pf.description              AS service,
                    ua.username                 AS processor,
                    q.status,
                    q.accepted,
                    q.addr_txt                  AS address,
                    q.remarks                   AS notes,
                    DATE(q.date_log)            AS date,
                    TIME(q.date_log)            AS time,
                    q.doc_sn_id                 
                FROM srf_servicerequest q
                LEFT JOIN process_flow_service pf ON pf.id = q.service_availed_id
                LEFT JOIN auth_user ua             ON ua.id = q.served_by_id
                WHERE DATE(q.date_log) BETWEEN %s AND %s
                AND pf.division = 'eimd'
                {decision_clause}
                ORDER BY q.id DESC
            """, (date_from, date_to))
            rows = cur.fetchall()

        grouped = {}
        for r in rows:
            key = r['estab_name'] or '(No Establishment)'
            if key not in grouped:
                grouped[key] = {
                    'estab_name': key,
                    'dealer':     r['dealer'] or '',
                    'visits':     [],
                }
            grouped[key]['visits'].append({
                'ticket':      r['id'],
                'client_name': r['client_name'] or '—',
                'service':     r['service'] or '—',
                'address':     r['address'] or '—',
                'processor':   r['processor'] or '—',
                'status':      r['status'] or '—',
                'accepted':    r['accepted'] if r['accepted'] is not None else None,
                'notes':       r['notes'] or '',
                'date':        str(r['date']) if r['date'] else '—',
                'time': fmt_time(r['time']) if r['time'] else '—',
                'doc_sn_id':   r['doc_sn_id'] if r['doc_sn_id'] else None,
            })

        result = sorted(grouped.values(), key=lambda x: x['estab_name'])
        return jsonify(result)
    finally:
        conn.close()


@app.route('/api/tracker/services', methods=['GET'])
def tracker_services():
    date_from = request.args.get('from',     date.today().isoformat())
    date_to   = request.args.get('to',       date.today().isoformat())
    decision  = request.args.get('decision', '')

    decision_clause = (
        "AND q.accepted IS NULL" if decision == 'pending'  else
        "AND q.accepted = 1"     if decision == 'accepted' else
        "AND q.accepted = 0"     if decision == 'rejected' else
        ""
    )
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT
                    pf.description                                                         AS service,
                    COUNT(*)                                                               AS total,
                    SUM(q.status = 'done')                                                 AS done,
                    SUM(q.status = 'serving')                                              AS serving,
                    SUM(q.status = 'waiting')                                              AS waiting,
                    GROUP_CONCAT(DISTINCT q.bus_name ORDER BY q.bus_name SEPARATOR ', ')   AS establishments
                FROM srf_servicerequest q
                LEFT JOIN process_flow_service pf ON pf.id = q.service_availed_id
                WHERE DATE(q.date_log) BETWEEN %s AND %s
                  AND pf.description IS NOT NULL
                  AND pf.division = 'eimd'
                  {decision_clause}
                GROUP BY pf.id, pf.description
                ORDER BY total DESC
            """, (date_from, date_to))
            return jsonify(cur.fetchall())
    finally:
        conn.close()


@app.route('/api/tracker/processors', methods=['GET'])
def tracker_processors():
    date_from = request.args.get('from',     date.today().isoformat())
    date_to   = request.args.get('to',       date.today().isoformat())
    decision  = request.args.get('decision', '')

    decision_clause = (
        "AND q.accepted IS NULL" if decision == 'pending'  else
        "AND q.accepted = 1"     if decision == 'accepted' else
        "AND q.accepted = 0"     if decision == 'rejected' else
        ""
    )
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT
                    ua.username                 AS processor,
                    COUNT(*)                    AS total,
                    SUM(q.accepted = 1)         AS accepted,
                    SUM(q.accepted = 0)         AS rejected,
                    SUM(q.accepted IS NULL)     AS pending
                FROM srf_servicerequest q
                LEFT JOIN auth_user ua ON ua.id = q.served_by_id
                LEFT JOIN process_flow_service pf ON pf.id = q.service_availed_id
                WHERE DATE(q.date_log) BETWEEN %s AND %s
                AND pf.division = 'eimd'
                AND q.served_by_id IS NOT NULL
                {decision_clause}
                GROUP BY ua.id, ua.username
                ORDER BY total DESC
            """, (date_from, date_to))
            processors = cur.fetchall()

            # Per-processor, per-service counts — used to build a breakdown column
            cur.execute(f"""
                SELECT
                    ua.username                              AS processor,
                    COALESCE(pf.description, 'Unspecified')  AS service,
                    COUNT(*)                                 AS cnt
                FROM srf_servicerequest q
                LEFT JOIN auth_user ua ON ua.id = q.served_by_id
                LEFT JOIN process_flow_service pf ON pf.id = q.service_availed_id
                WHERE DATE(q.date_log) BETWEEN %s AND %s
                AND pf.division = 'eimd'
                AND q.served_by_id IS NOT NULL
                {decision_clause}
                GROUP BY ua.id, ua.username, pf.id, pf.description
                ORDER BY ua.username, cnt DESC
            """, (date_from, date_to))
            service_rows = cur.fetchall()

            services_by_processor = {}
            for row in service_rows:
                services_by_processor.setdefault(row['processor'], []).append({
                    'service': row['service'],
                    'count':   row['cnt'],
                })

            for p in processors:
                p['services'] = services_by_processor.get(p['processor'], [])

            return jsonify(processors)
    finally:
        conn.close()

# ── RUN ────────────────────────────────────────────────────────────────────────

if __name__ == '__main__':
    # app.run(debug=True, host='0.0.0.0', port=5001) #comment this line when using waitress
    # Windows — increase waitress threads
    from waitress import serve
    serve(app, host='0.0.0.0', port=5001, threads=16)