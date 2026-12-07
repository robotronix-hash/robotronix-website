#!/usr/bin/env python3
"""
Secure local web & upload server for Robotronix Club.
Zero third-party dependencies — Python 3 standard library only.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sys
import threading
import time
import urllib.parse
import uuid
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
UPLOADS_DIR = (BASE_DIR / "uploads" / "gallery").resolve()
TEAM_UPLOADS_DIR = (BASE_DIR / "uploads" / "team").resolve()
GALLERY_FILE = (BASE_DIR / "gallery.json").resolve()
TEAM_FILE = (BASE_DIR / "data.json").resolve()
SECRETS_FILE = (BASE_DIR / ".admin-secrets.json").resolve()

MAX_JSON_BODY = 12 * 1024 * 1024  # 12 MB (covers 8 MB image + base64 overhead)
MAX_IMAGE_BYTES = 8 * 1024 * 1024
SESSION_TTL_SECONDS = 12 * 60 * 60
PBKDF2_ITERATIONS = 150_000
MAX_LOGIN_ATTEMPTS = 5
LOGIN_WINDOW_SECONDS = 300

FILE_LOCK = threading.Lock()
LOGIN_ATTEMPTS: dict[str, list[float]] = {}

CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://cdn.jsdelivr.net; "
    "script-src-attr 'none'; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; "
    "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com; "
    "img-src 'self' data: blob: https:; "
    "connect-src 'self' https://api.cloudinary.com https://*.supabase.co; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'; "
    "form-action 'self'"
)


def _hash_password(password: str, salt_hex: str | None = None) -> tuple[str, str]:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return salt.hex(), digest.hex()


def _load_or_init_secrets() -> dict:
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    TEAM_UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    if SECRETS_FILE.exists():
        try:
            data = json.loads(SECRETS_FILE.read_text("utf-8"))
            if all(k in data for k in ("hmac_key", "salt", "password_hash")):
                return data
        except (OSError, json.JSONDecodeError):
            pass

    initial_password = os.environ.get("ROBOTRONIX_ADMIN_PASS") or "Robotronix@2026"
    salt_hex, hash_hex = _hash_password(initial_password)
    data = {
        "username": "admin",
        "hmac_key": secrets.token_hex(32),
        "salt": salt_hex,
        "password_hash": hash_hex,
    }
    _atomic_write_text(SECRETS_FILE, json.dumps(data, indent=2))
    try:
        os.chmod(SECRETS_FILE, 0o600)
    except OSError:
        pass
    return data


def _atomic_write_text(target: Path, content: str) -> None:
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, target)


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(val: str) -> bytes:
    padding = "=" * (-len(val) % 4)
    return base64.urlsafe_b64decode(val + padding)


def _sign_session(username: str, hmac_key_hex: str) -> tuple[str, str]:
    csrf = secrets.token_urlsafe(24)
    payload = {
        "u": username,
        "exp": int(time.time()) + SESSION_TTL_SECONDS,
        "csrf": csrf,
    }
    encoded = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(bytes.fromhex(hmac_key_hex), encoded.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{encoded}.{sig}", csrf


def _verify_session(token: str, hmac_key_hex: str) -> dict | None:
    if not token or "." not in token:
        return None
    encoded, sig = token.split(".", 1)
    expected = hmac.new(bytes.fromhex(hmac_key_hex), encoded.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        payload = json.loads(_b64u_decode(encoded).decode("utf-8"))
    except (ValueError, json.JSONDecodeError):
        return None
    if int(payload.get("exp", 0)) < int(time.time()):
        return None
    return payload


def _clean_text(value: object, max_len: int = 240) -> str:
    text = re.sub(r"[\x00-\x1f\x7f]", " ", str(value or "")).strip()
    return text[:max_len]


def _detect_image_extension(raw: bytes) -> str | None:
    if raw.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return ".webp"
    return None


def _read_gallery() -> list[dict]:
    if not GALLERY_FILE.exists():
        return []
    try:
        data = json.loads(GALLERY_FILE.read_text("utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, json.JSONDecodeError):
        return []


def _read_team() -> list[dict]:
    if not TEAM_FILE.exists():
        return []
    try:
        data = json.loads(TEAM_FILE.read_text("utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, json.JSONDecodeError):
        return []


def _validate_and_decode_image(data_url: str) -> tuple[bytes, str] | tuple[None, str]:
    match = re.match(r"^data:image/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$", data_url)
    if not match:
        return None, "Only JPG, PNG, and WebP images are permitted"
    try:
        raw_bytes = base64.b64decode(match.group(2), validate=True)
    except ValueError:
        return None, "Corrupted image encoding"
    if len(raw_bytes) == 0 or len(raw_bytes) > MAX_IMAGE_BYTES:
        return None, "Image size must be between 1 byte and 8 MB"
    ext = _detect_image_extension(raw_bytes)
    if not ext:
        return None, "Image content failed magic-byte validation"
    return raw_bytes, ext


SECRETS = _load_or_init_secrets()


class RobotronixHandler(BaseHTTPRequestHandler):
    server_version = "RobotronixHTTP/1.0"

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write(f"[{self.log_date_time_string()}] {self.address_string()} - {fmt % args}\n")

    def _send_security_headers(self, no_store: bool = False) -> None:
        self.send_header("Content-Security-Policy", CSP_POLICY)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if no_store:
            self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: int, payload: object, extra_headers: list[tuple[str, str]] | None = None) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_security_headers(no_store=True)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict | list | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length <= 0 or length > MAX_JSON_BODY:
            return None
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None

    def _get_session(self) -> dict | None:
        raw_cookie = self.headers.get("Cookie", "")
        if not raw_cookie:
            return None
        jar = cookies.SimpleCookie()
        try:
            jar.load(raw_cookie)
        except cookies.CookieError:
            return None
        morsel = jar.get("rbx_session")
        if not morsel:
            return None
        return _verify_session(morsel.value, SECRETS["hmac_key"])

    def _require_auth_and_csrf(self) -> dict | None:
        session = self._get_session()
        if not session:
            self._send_json(401, {"error": "Authentication required"})
            return None
        csrf_header = self.headers.get("X-CSRF-Token", "")
        if not csrf_header or not hmac.compare_digest(csrf_header, str(session.get("csrf", ""))):
            self._send_json(403, {"error": "Invalid CSRF token"})
            return None
        return session

    def _is_rate_limited(self, ip: str) -> bool:
        now = time.time()
        attempts = [ts for ts in LOGIN_ATTEMPTS.get(ip, []) if now - ts < LOGIN_WINDOW_SECONDS]
        LOGIN_ATTEMPTS[ip] = attempts
        return len(attempts) >= MAX_LOGIN_ATTEMPTS

    def _record_failed_login(self, ip: str) -> None:
        LOGIN_ATTEMPTS.setdefault(ip, []).append(time.time())

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/session":
            session = self._get_session()
            if session:
                self._send_json(200, {
                    "authenticated": True,
                    "user": session.get("u", "admin"),
                    "csrfToken": session.get("csrf", ""),
                })
            else:
                self._send_json(200, {"authenticated": False})
            return

        if path == "/api/gallery":
            with FILE_LOCK:
                items = _read_gallery()
            self._send_json(200, items)
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/login":
            ip = self.client_address[0]
            if self._is_rate_limited(ip):
                self._send_json(429, {"error": "Too many failed attempts. Please wait a few minutes."})
                return

            body = self._read_json_body()
            if not isinstance(body, dict):
                self._send_json(400, {"error": "Invalid JSON payload"})
                return

            username = str(body.get("username", "")).strip()
            password = str(body.get("password", ""))
            expected_user = SECRETS.get("username", "admin")
            _, candidate_hash = _hash_password(password, SECRETS["salt"])

            user_ok = hmac.compare_digest(username, expected_user)
            pass_ok = hmac.compare_digest(candidate_hash, SECRETS["password_hash"])
            if not (user_ok and pass_ok):
                self._record_failed_login(ip)
                self._send_json(401, {"error": "Invalid username or password"})
                return

            LOGIN_ATTEMPTS.pop(ip, None)
            token, csrf = _sign_session(expected_user, SECRETS["hmac_key"])
            cookie_val = f"rbx_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_TTL_SECONDS}"
            self._send_json(
                200,
                {"ok": True, "user": expected_user, "csrfToken": csrf},
                extra_headers=[("Set-Cookie", cookie_val)],
            )
            return

        if path == "/api/logout":
            cookie_val = "rbx_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
            self._send_json(200, {"ok": True}, extra_headers=[("Set-Cookie", cookie_val)])
            return

        if path == "/api/change-password":
            if not self._require_auth_and_csrf():
                return
            body = self._read_json_body()
            if not isinstance(body, dict):
                self._send_json(400, {"error": "Invalid payload"})
                return
            current_pass = str(body.get("currentPassword", ""))
            new_pass = str(body.get("newPassword", ""))
            if len(new_pass) < 10:
                self._send_json(400, {"error": "New password must be at least 10 characters"})
                return
            _, cur_hash = _hash_password(current_pass, SECRETS["salt"])
            if not hmac.compare_digest(cur_hash, SECRETS["password_hash"]):
                self._send_json(403, {"error": "Current password is incorrect"})
                return
            new_salt, new_hash = _hash_password(new_pass)
            with FILE_LOCK:
                SECRETS["salt"] = new_salt
                SECRETS["password_hash"] = new_hash
                _atomic_write_text(SECRETS_FILE, json.dumps(SECRETS, indent=2))
            self._send_json(200, {"ok": True})
            return

        if path == "/api/gallery/upload":
            if not self._require_auth_and_csrf():
                return
            body = self._read_json_body()
            if not isinstance(body, dict):
                self._send_json(400, {"error": "Invalid upload payload"})
                return

            event_name = _clean_text(body.get("event"), 80)
            title = _clean_text(body.get("title"), 120) or "Club Event Photo"
            date = _clean_text(body.get("date"), 40)
            caption = _clean_text(body.get("caption"), 300)
            data_url = str(body.get("dataUrl", ""))

            if not event_name:
                self._send_json(400, {"error": "Event name is required"})
                return

            match = re.match(r"^data:image/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$", data_url)
            if not match:
                self._send_json(400, {"error": "Only JPG, PNG, and WebP images are permitted"})
                return

            try:
                raw_bytes = base64.b64decode(match.group(2), validate=True)
            except ValueError:
                self._send_json(400, {"error": "Corrupted image encoding"})
                return

            if len(raw_bytes) == 0 or len(raw_bytes) > MAX_IMAGE_BYTES:
                self._send_json(400, {"error": "Image size must be between 1 byte and 8 MB"})
                return

            ext = _detect_image_extension(raw_bytes)
            if not ext:
                self._send_json(400, {"error": "Image content failed magic-byte validation"})
                return

            UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
            photo_id = uuid.uuid4().hex[:16]
            filename = f"{photo_id}{ext}"
            dest = (UPLOADS_DIR / filename).resolve()
            if dest.parent != UPLOADS_DIR:
                self._send_json(400, {"error": "Invalid destination path"})
                return

            dest.write_bytes(raw_bytes)
            record = {
                "id": photo_id,
                "title": title,
                "event": event_name,
                "date": date,
                "caption": caption,
                "url": f"uploads/gallery/{filename}",
            }

            with FILE_LOCK:
                items = _read_gallery()
                items.insert(0, record)
                _atomic_write_text(GALLERY_FILE, json.dumps(items, indent=2))

            self._send_json(201, {"ok": True, "photo": record})
            return

        if path == "/api/team":
            if not self._require_auth_and_csrf():
                return
            body = self._read_json_body()
            if not isinstance(body, list):
                self._send_json(400, {"error": "Team data must be a JSON array"})
                return
            with FILE_LOCK:
                _atomic_write_text(TEAM_FILE, json.dumps(body, indent=2) + "\n")
            self._send_json(200, {"ok": True})
            return

        if path == "/api/team/upload-photo":
            if not self._require_auth_and_csrf():
                return
            body = self._read_json_body()
            if not isinstance(body, dict):
                self._send_json(400, {"error": "Invalid payload"})
                return

            try:
                head_idx = int(body.get("headIndex"))
            except (TypeError, ValueError):
                self._send_json(400, {"error": "Invalid headIndex"})
                return

            member_raw = body.get("memberIndex")
            member_idx = None
            if member_raw is not None and member_raw != "":
                try:
                    member_idx = int(member_raw)
                except (TypeError, ValueError):
                    self._send_json(400, {"error": "Invalid memberIndex"})
                    return

            raw_bytes, ext_or_err = _validate_and_decode_image(str(body.get("dataUrl", "")))
            if raw_bytes is None:
                self._send_json(400, {"error": ext_or_err})
                return

            TEAM_UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
            filename = f"{uuid.uuid4().hex[:16]}{ext_or_err}"
            dest = (TEAM_UPLOADS_DIR / filename).resolve()
            if dest.parent != TEAM_UPLOADS_DIR:
                self._send_json(400, {"error": "Invalid destination path"})
                return

            old_img = ""
            with FILE_LOCK:
                team = _read_team()
                if not (0 <= head_idx < len(team)):
                    self._send_json(404, {"error": "Team head not found"})
                    return
                if member_idx is None:
                    old_img = str(team[head_idx].get("img", ""))
                    dest.write_bytes(raw_bytes)
                    team[head_idx]["img"] = f"uploads/team/{filename}"
                else:
                    members = team[head_idx].get("members") or []
                    if not (0 <= member_idx < len(members)):
                        self._send_json(404, {"error": "Team member not found"})
                        return
                    old_img = str(members[member_idx].get("img", ""))
                    dest.write_bytes(raw_bytes)
                    members[member_idx]["img"] = f"uploads/team/{filename}"
                _atomic_write_text(TEAM_FILE, json.dumps(team, indent=2) + "\n")

            if old_img.startswith("uploads/team/"):
                old_file = (BASE_DIR / old_img).resolve()
                if old_file.parent == TEAM_UPLOADS_DIR and old_file.is_file():
                    try:
                        old_file.unlink()
                    except OSError:
                        pass

            self._send_json(201, {"ok": True, "img": f"uploads/team/{filename}"})
            return

        self._send_json(404, {"error": "API endpoint not found"})

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/team/photo":
            if not self._require_auth_and_csrf():
                return
            params = urllib.parse.parse_qs(parsed.query)
            try:
                head_idx = int((params.get("headIndex") or [""])[0])
            except ValueError:
                self._send_json(400, {"error": "Invalid headIndex"})
                return
            member_param = (params.get("memberIndex") or [""])[0]
            member_idx = None
            if member_param != "":
                try:
                    member_idx = int(member_param)
                except ValueError:
                    self._send_json(400, {"error": "Invalid memberIndex"})
                    return

            old_img = ""
            with FILE_LOCK:
                team = _read_team()
                if not (0 <= head_idx < len(team)):
                    self._send_json(404, {"error": "Team head not found"})
                    return
                if member_idx is None:
                    old_img = str(team[head_idx].get("img", ""))
                    team[head_idx]["img"] = ""
                else:
                    members = team[head_idx].get("members") or []
                    if not (0 <= member_idx < len(members)):
                        self._send_json(404, {"error": "Team member not found"})
                        return
                    old_img = str(members[member_idx].get("img", ""))
                    members[member_idx]["img"] = ""
                _atomic_write_text(TEAM_FILE, json.dumps(team, indent=2) + "\n")

            if old_img.startswith("uploads/team/"):
                old_file = (BASE_DIR / old_img).resolve()
                if old_file.parent == TEAM_UPLOADS_DIR and old_file.is_file():
                    try:
                        old_file.unlink()
                    except OSError:
                        pass
            self._send_json(200, {"ok": True})
            return

        if parsed.path != "/api/gallery":
            self._send_json(404, {"error": "Endpoint not found"})
            return

        if not self._require_auth_and_csrf():
            return

        params = urllib.parse.parse_qs(parsed.query)
        target_id = (params.get("id") or [""])[0].strip()
        if not target_id:
            self._send_json(400, {"error": "Missing photo id"})
            return

        removed_item = None
        with FILE_LOCK:
            items = _read_gallery()
            kept = []
            for item in items:
                if str(item.get("id", "")) == target_id and removed_item is None:
                    removed_item = item
                else:
                    kept.append(item)
            if not removed_item:
                self._send_json(404, {"error": "Photo not found"})
                return
            _atomic_write_text(GALLERY_FILE, json.dumps(kept, indent=2))

        url = str(removed_item.get("url", ""))
        if url.startswith("uploads/gallery/"):
            candidate = (BASE_DIR / url).resolve()
            if candidate.parent == UPLOADS_DIR and candidate.is_file():
                try:
                    candidate.unlink()
                except OSError:
                    pass

        self._send_json(200, {"ok": True})

    def _serve_static(self, raw_path: str) -> None:
        decoded = urllib.parse.unquote(raw_path).lstrip("/")
        if not decoded:
            decoded = "index.html"

        # Block hidden files, server scripts, and path traversal
        parts = Path(decoded).parts
        if any(p.startswith(".") or p == ".." for p in parts):
            self.send_error(403, "Forbidden")
            return

        target = (BASE_DIR / decoded).resolve()
        try:
            target.relative_to(BASE_DIR)
        except ValueError:
            self.send_error(403, "Forbidden")
            return

        if target.suffix.lower() in {".py", ".pyc", ".env"}:
            self.send_error(403, "Forbidden")
            return

        if target.is_dir():
            target = (target / "index.html").resolve()
        elif not target.exists() and not target.suffix:
            html_candidate = (BASE_DIR / f"{decoded}.html").resolve()
            if html_candidate.is_file() and html_candidate.parent == BASE_DIR:
                target = html_candidate

        if not target.is_file():
            self.send_error(404, "File not found")
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix.lower() == ".svg":
            ctype = "image/svg+xml"
        elif not ctype:
            ctype = "application/octet-stream"

        data = target.read_bytes()
        is_sensitive_page = target.name == "admin.html"
        self.send_response(200)
        self._send_security_headers(no_store=is_sensitive_page)
        if not is_sensitive_page:
            if target.suffix.lower() in {".html", ".css", ".js", ".json", ".svg"}:
                self.send_header("Cache-Control", "public, max-age=0, must-revalidate")
            else:
                self.send_header("Cache-Control", "public, max-age=86400")
        self.send_header("Content-Type", f"{ctype}; charset=utf-8" if ctype.startswith(("text/", "application/javascript", "application/json")) else ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer((host, port), RobotronixHandler)
    print(f"Robotronix local server running at http://{host}:{port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
