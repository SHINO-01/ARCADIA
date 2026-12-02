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


def test_revoked_user_session_is_rejected():
    from app.core.auth import REVOKED
    tok = sign_session({"id": "gone", "username": "gone", "role": "operator"})
    assert verify_session(tok)
    REVOKED.add("gone")
    try:
        assert verify_session(tok) is None
    finally:
        REVOKED.discard("gone")


def test_roles():
    assert role_allows("viewer", "GET", "/api/fleet") and not role_allows("viewer", "POST", "/api/fleet/estop")
    assert role_allows("operator", "POST", "/api/fleet/estop") and not role_allows("operator", "POST", "/api/auth/users")
    assert role_allows("admin", "POST", "/api/auth/users") and role_allows("admin", "DELETE", "/api/zones/x")
    assert not role_allows(None, "GET", "/api/fleet")
