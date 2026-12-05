"""Authorize Oxroute to read Gmail (scope gmail.readonly) and write the protected token file.

uv run scripts/gmail_auth.py CLIENT_SECRET.json [TOKEN_FILE] [--port 8765]

CLIENT_SECRET.json is the Desktop-app OAuth client downloaded from Google Cloud.
Google does not offer gmail.readonly on its device flow, so this uses the
installed-app flow with a loopback redirect and PKCE. TOKEN_FILE defaults to
~/.config/oxroute/gmail-token.json; point [inbox] gmail_token_file at it.
"""
import argparse, base64, hashlib, http.server, json, os, secrets, urllib.parse, urllib.request

parser = argparse.ArgumentParser()
parser.add_argument("client")
parser.add_argument("token", nargs="?", default="~/.config/oxroute/gmail-token.json")
parser.add_argument("--port", type=int, default=8765)
args = parser.parse_args()

client = json.load(open(args.client))
client = client.get("installed") or client["web"]
redirect = f"http://127.0.0.1:{args.port}/"
verifier = secrets.token_urlsafe(64)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
print("Open this URL and approve read-only Gmail access:\n" + client["auth_uri"] + "?" + urllib.parse.urlencode({
    "client_id": client["client_id"], "redirect_uri": redirect, "response_type": "code",
    "scope": "https://www.googleapis.com/auth/gmail.readonly", "access_type": "offline", "prompt": "consent",
    "code_challenge": challenge, "code_challenge_method": "S256"}), flush=True)

class Callback(http.server.BaseHTTPRequestHandler):
    query = {}
    def do_GET(self):
        Callback.query = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(self.path).query))
        self.send_response(200); self.end_headers()
        self.wfile.write(b"Oxroute is authorized. You can close this tab.")
    def log_message(self, *_): pass

http.server.HTTPServer(("127.0.0.1", args.port), Callback).handle_request()
code = Callback.query.get("code")
if not code:
    raise SystemExit(f"Authorization failed: {Callback.query.get('error', 'no code returned')}")
grant = json.load(urllib.request.urlopen(urllib.request.Request(client["token_uri"], urllib.parse.urlencode({
    "client_id": client["client_id"], "client_secret": client["client_secret"], "code": code,
    "code_verifier": verifier, "grant_type": "authorization_code", "redirect_uri": redirect}).encode())))
path = os.path.expanduser(args.token)
os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as out:
    json.dump({"client_id": client["client_id"], "client_secret": client["client_secret"],
               "refresh_token": grant["refresh_token"], "token_uri": client["token_uri"]}, out)
profile = json.load(urllib.request.urlopen(urllib.request.Request(
    "https://gmail.googleapis.com/gmail/v1/users/me/profile", headers={"Authorization": "Bearer " + grant["access_token"]})))
print(f"Authorized {profile['emailAddress']}; wrote {path}")
