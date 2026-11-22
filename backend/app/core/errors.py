"""Validation errors without the secrets that were typed.

FastAPI's default 422 response repeats each rejected value back as "input". For a password, a
reset token or a sign-in code that sends the secret back over the wire and into any log that
records responses. The response keeps FastAPI's shape and messages; only those values are removed.
"""
from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

SECRET_WORDS = ("password", "token", "secret", "code")


def _secret(name) -> bool:
    return any(word in str(name).lower() for word in SECRET_WORDS)


def _redact(value):
    if isinstance(value, dict):
        return {key: "[hidden]" if _secret(key) else _redact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_redact(item) for item in value]
    return value


def safe_errors(errors) -> list[dict]:
    cleaned = []
    for error in errors:
        error = dict(error)
        if any(_secret(part) for part in error.get("loc", ())):
            error.pop("input", None)
            error.pop("ctx", None)
        elif "input" in error:
            error["input"] = _redact(error["input"])
        cleaned.append(error)
    return cleaned


def install(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(status_code=422, content={"detail": jsonable_encoder(safe_errors(exc.errors()))})
