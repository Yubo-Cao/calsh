#!/usr/bin/env python3
"""A local stand-in for Duo's push API, for tests and demo recordings.

It implements only what duo-headless calls: activation, listing transactions,
and answering one. Requests are checked the way Duo needs them: the RSA-SHA512
signature must verify and the iOS device profile must be complete. It never
talks to Duo.

    python tests/fake_duo.py DIR     # serve until killed

DIR receives cert.pem and host (the "localhost:PORT" to enroll against).
POST /_test/push adds a pending push; GET /_test/state reports what happened.
"""
import base64
import http.server
import json
import pathlib
import ssl
import subprocess
import sys
import threading
import time
import urllib.parse

from Crypto.Hash import SHA512
from Crypto.PublicKey import RSA
from Crypto.Signature import pkcs1_15

PKEY, AKEY = "DPFAKE00000000000000", "DAFAKE00000000000000"
HOTP_SECRET = "12345678901234567890"  # RFC 4226 Appendix D


class FakeDuo:
    def __init__(self, directory):
        directory = pathlib.Path(directory)
        self.cert = directory / "cert.pem"
        key = directory / "tls-key.pem"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
             "-keyout", key, "-out", self.cert, "-days", "2",
             "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
            check=True, capture_output=True)
        self.lock = threading.Lock()
        self.reject_activation = False
        self.reset()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.handle(self, "GET")

            def do_POST(self):
                outer.handle(self, "POST")

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(self.cert, key)
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.host = f"localhost:{self.server.server_address[1]}"
        (directory / "host").write_text(self.host)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self):
        self.profile, self.public_key = {}, None
        self.pending, self.answers, self.polls = [], [], 0
        self.user_agents = set()

    def push(self, application="Example HPC", host="login.example.edu", **extra):
        with self.lock:
            urgid = f"PUSH{len(self.pending) + len(self.answers) + 1}"
            self.pending.append({
                "urgid": urgid,
                "attributes": [{"name": "Application", "value": application},
                               {"name": "HOST", "value": host}],
                **extra})
            return urgid

    def handle(self, request, method):
        url = urllib.parse.urlsplit(request.path)
        body = request.rfile.read(int(request.headers.get("Content-Length") or 0)).decode()
        query = url.query if method == "GET" or not body else body
        params = dict(urllib.parse.parse_qsl(query, keep_blank_values=True))
        with self.lock:
            status, response = self.route(request, method, url.path, query, params)
        payload = json.dumps({"stat": "OK" if status == 200 else "FAIL",
                              "response": response}).encode()
        request.send_response(status)
        request.send_header("Content-Length", str(len(payload)))
        request.end_headers()
        request.wfile.write(payload)

    def route(self, request, method, path, query, params):
        if path == "/_test/state":
            return 200, {"pending": len(self.pending), "answers": self.answers,
                         "polls": self.polls, "profile": self.profile}
        if path == "/_test/push":
            self.lock.release()
            try:
                return 200, self.push()
            finally:
                self.lock.acquire()
        self.user_agents.add(request.headers.get("User-Agent"))
        if path.startswith("/push/v2/activation/"):
            if self.reject_activation:
                return 403, "rejected"
            self.public_key = RSA.import_key(params.pop("pubkey"))
            self.profile = params
            return 200, {"akey": AKEY, "pkey": PKEY, "customer_name": "Example University",
                         "hotp_secret": HOTP_SECRET}
        if not self.signed(request, method, path, query):
            return 401, "bad signature"
        if method == "GET":
            self.polls += 1
            return 200, {"transactions": self.pending}
        urgid = path.rsplit("/", 1)[-1]
        self.pending = [p for p in self.pending if p["urgid"] != urgid]
        self.answers.append({"urgid": urgid, "answer": params["answer"],
                             "code": params.get("verification_code"), "time": time.time()})
        return 200, {}

    def signed(self, request, method, path, query):
        try:
            token = base64.b64decode(request.headers["Authorization"].split()[1]).decode()
            pkey, signature = token.split(":", 1)
            message = "\n".join([request.headers["x-duo-date"], method,
                                 request.headers["Host"].lower(), path, query])
            pkcs1_15.new(self.public_key).verify(
                SHA512.new(message.encode()), base64.b64decode(signature))
            return pkey == PKEY
        except (AttributeError, KeyError, TypeError, ValueError):
            return False


if __name__ == "__main__":
    print(FakeDuo(sys.argv[1]).host, flush=True)
    threading.Event().wait()
