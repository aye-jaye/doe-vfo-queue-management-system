# DOE VFO Queueing System

A queueing and evaluation system for DOE VFO service requests, built with a Flask + MySQL
backend and a vanilla HTML/CSS/JS frontend.

## Features

- Live queue with ticket numbers, staff assignment, and status tracking
- Search and filter the queue by ticket, name, establishment, processor, and status
- Evaluation page with Approve/Reject decisions, synced with an external SRF system
- Processor performance tracker with bar/pie charts and Excel export
- Staff dashboard with absent/available toggling
- Public-facing "Now Serving" display screen (`display.html`)

## Requirements

- Python 3.9+
- MySQL (or a compatible server) with a database matching your `DB_NAME`
- pip

## Setup

1. **Clone the repo**
   ```bash
   git clone https://github.com/<your-username>/<your-repo>.git
   cd <your-repo>
   ```

2. **Create a virtual environment and install dependencies**
   ```bash
   python -m venv venv
   source venv/bin/activate     # Windows: venv\Scripts\activate
   pip install -r requirements.txt
   ```

   Dependencies (`requirements.txt`):
   | Package         | Used for                                      |
   |-----------------|------------------------------------------------|
   | `flask`         | Web framework / API routes                      |
   | `pymysql`       | MySQL database driver                            |
   | `python-dotenv` | Loads `.env` into environment variables           |
   | `flask-cors`    | CORS support for the API                           |
   | `passlib`       | Password hashing (`django_pbkdf2_sha256`)           |
   | `dbutils`       | Connection pooling (`PooledDB`)                      |

3. **Configure environment variables**

   Copy the example file and fill in your real values:
   ```bash
   cp env.example .env
   ```

   | Variable      | Description                                  | Default   |
   |---------------|-----------------------------------------------|-----------|
   | `SECRET_KEY`  | Flask session secret                           | —         |
   | `DB_HOST`     | MySQL host                                     | —         |
   | `DB_USER`     | MySQL username                                 | —         |
   | `DB_PASSWORD` | MySQL password                                 | —         |
   | `DB_NAME`     | MySQL database name                            | `dms_db`  |
   | `STAFF_PIN`   | PIN used to unlock staff-only actions in the UI| —         |

   `.env` is git-ignored — never commit real credentials. `env.example` should only
   contain placeholder values and is safe to commit.

4. **Run the server**
   ```bash
   python app.py
   ```
   The app runs at `http://localhost:5001` by default (`app.run(host='0.0.0.0', port=5001)`).

## Project structure

```
.
├── app.py              # Flask backend + MySQL queries
├── index.html           # Main queue / tracker dashboard
├── evaluate.html         # Evaluation page for a single application
├── login.html            # Staff login
├── display.html          # Public "Now Serving" display
├── css/
│   └── style.css
├── js/
│   ├── app.js            # Dashboard logic (queue, tracker, charts, export)
│   ├── queue.js           # Queue state + server sync
│   └── toast.js           # Toast notification helper
├── env.example            # Template for required environment variables
└── requirements.txt        # Python dependencies
```

## Deployment notes

- Set the environment variables listed above directly in your hosting platform's
  dashboard/settings (Render, Railway, PythonAnywhere, etc.) — do not upload `.env`.
- `debug=True` is set in `app.run(...)` for local development; turn this off before
  deploying to production.