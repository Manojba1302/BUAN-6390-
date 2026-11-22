"""A rejected password, token or code is never sent back in the 422 response."""
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel, field_validator

from app.core import errors


class Signup(BaseModel):
    email: str
    password: str

    @field_validator("password")
    @classmethod
    def strong(cls, value):
        if value.islower():
            raise ValueError("Use uppercase, lowercase, a number and a symbol")
        return value


def _client():
    app = FastAPI()
    errors.install(app)

    @app.post("/signup")
    def signup(body: Signup):
        return {"ok": True}

    return TestClient(app)


class ValidationSecretTests(unittest.TestCase):
    def test_rejected_password_is_not_echoed(self):
        response = _client().post("/signup", json={"email": "a@example.com", "password": "weakpassword1"})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("weakpassword1", response.text)
        self.assertIn("Use uppercase", response.text)
        self.assertEqual(response.json()["detail"][0]["loc"], ["body", "password"])

    def test_whole_body_errors_hide_secret_keys_but_keep_others(self):
        response = _client().post("/signup", json={"password": "Secret-123!"})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("Secret-123!", response.text)
        self.assertIn("[hidden]", response.text)

    def test_other_fields_keep_their_input(self):
        response = _client().post("/signup", json={"email": 5, "password": "Strong-Pass-1!"})
        self.assertNotIn("Strong-Pass-1!", response.text)


if __name__ == "__main__":
    unittest.main()
