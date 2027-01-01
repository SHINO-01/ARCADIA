from app.core.auth import hash_password, role_allows, sign_session, verify_password, verify_session


def test_password_hash_roundtrip():
    h = hash_password("correct horse")
    assert h.startswith("pbkdf2$") and verify_password("correct horse", h)
    assert not verify_password("wrong", h)
    assert hash_password("same") != hash_password("same")  # salted


def test_session_token_roundtrip_and_tamper():
    tok = sign_session({"id": "u1", "username": "shino", "role": "operator"})
    data = verify_session(tok)
    assert data and data["name"] == "shino" and data["role"] == "operator"
    body, sig = tok.rsplit(".", 1)
    assert verify_session(body + "." + sig[:-2] + "xx") is None
    assert verify_session(None) is None
    assert verify_session(sign_session({"id": "u1", "username": "x", "role": "viewer"}, ttl_s=-1)) is None


def test_published_or_short_keys_are_never_used(monkeypatch):
    from app.core import auth
    for weak in ("", "short", "change-me-arcadia-dev-secret", "change-me" * 8):
        monkeypatch.setattr(auth.settings, "secret_key", weak)
        assert auth._signing_key() != weak.encode() and len(auth._signing_key()) >= auth.MIN_SECRET_LEN
    monkeypatch.setattr(auth.settings, "secret_key", "k" * 40)
    assert auth._signing_key() == b"k" * 40


def test_throttle_window():
    from app.core.auth import Throttle
    t = Throttle(3, 60)
    assert [t.take("a", now=k) for k in range(3)] == [0, 0, 0]
    assert 0 < t.take("a", now=3) <= 60 and t.take("b", now=3) == 0
    assert t.take("a", now=61) == 0      # the two oldest left the window; a refused attempt was not counted
    t.give_back("a")
    assert [t.take("a", now=61) > 0 for _ in range(3)] == [False, False, True]
    t.clear("a")
    assert t.take("a", now=61) == 0


def test_throttle_forgets_old_keys():
    from app.core.auth import Throttle
    t = Throttle(3, 60)
    for k in range(5001):
        t.take(str(k), now=0)
    t.take("new", now=100)
    assert list(t._tries) == ["new"]
    t.give_back("new")
    t.give_back("unknown")
    assert not t._tries


def test_sign_in_address():
    from types import SimpleNamespace as NS

    from app.api.auth import _address
    def of(host):
        return _address(NS(client=NS(host=host)))
    assert of("203.0.113.7") == "203.0.113.7" and of("testclient") == "testclient" and _address(NS(client=None)) == "?"
    assert of("2001:db8:1:2::1") == of("2001:db8:1:2:ffff::9") != of("2001:db8:1:3::1")
    assert of("::ffff:203.0.113.7") != of("::ffff:203.0.113.8")


def test_audit_never_keeps_secrets():
    import json
    from app.services.audit import body_detail
    body = {"username": "eve", "password": "hunter2-secret", "nested": [{"api_key": "hunter2-secret", "n": 1}]}
    for path in ("/api/auth/login", "/api/auth/users", "/api/farms"):
        assert "hunter2" not in json.dumps(body_detail(path, json.dumps(body).encode()))
    assert body_detail("/api/farms", b'{"name":"North"}') == {"name": "North"}
    long = json.dumps({"password": "hunter2-secret", "pad": "x" * 5000}).encode()
    assert "hunter2" not in body_detail("/api/farms", long) and len(body_detail("/api/farms", long)) < 700
    assert "hunter2" not in body_detail("/api/farms/import", b"\xff--boundary password=hunter2-secret")
    assert body_detail("/api/farms", b"") is None
    assert body_detail("/api/farms", b'{"pass\\u0000word":"hunter2-secret","a":["x\\u0000y"]}') == {"password": "[redacted]", "a": ["xy"]}
    assert "not JSON" in body_detail("/api/farms", b"[" * 200_000)


def test_roles():
    assert role_allows("viewer", "GET", "/api/fleet") and not role_allows("viewer", "POST", "/api/fleet/estop")
    assert role_allows("operator", "POST", "/api/fleet/estop") and not role_allows("operator", "POST", "/api/auth/users")
    assert role_allows("admin", "POST", "/api/auth/users") and role_allows("admin", "DELETE", "/api/zones/x")
    assert not role_allows(None, "GET", "/api/fleet")
    assert role_allows("viewer", "POST", "/api/auth/logout") and role_allows("viewer", "POST", "/api/auth/password")
