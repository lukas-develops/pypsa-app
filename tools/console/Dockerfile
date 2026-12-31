# syntax=docker/dockerfile:1
# Build from the repo root, the SPA imports the app's UI primitives from frontend/app/src.

FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

# Stage 1: console SPA.
FROM node:26-slim@sha256:ec7758ee051e457b468b32bde57b0879010b325bb9862718e9615225ce4aaae1 AS frontend

WORKDIR /build/tools/console/frontend

COPY tools/console/frontend/package.json tools/console/frontend/package-lock.json ./
RUN npm ci
COPY frontend/app/src/components/ui/ /build/frontend/app/src/components/ui/
COPY frontend/app/src/tokens.css /build/frontend/app/src/tokens.css
COPY tools/console/frontend/ ./
RUN npx vite build

# Stage 2: the Python environment, built where uv lives so the runtime stage needs no uv.
FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a AS builder

COPY --from=uv /uv /bin/uv

WORKDIR /app

COPY tools/console/pyproject.toml tools/console/uv.lock tools/console/README.md ./
RUN uv sync --frozen --no-dev --no-install-project

COPY tools/console/console/ console/
COPY --from=frontend /build/tools/console/console/static console/static
RUN uv sync --frozen --no-dev

# Stage 3: console runtime, the app directory and its venv from the builder (same base image and path).
FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a

WORKDIR /app

COPY --from=builder /app /app

ENV PATH="/app/.venv/bin:$PATH" \
    CONSOLE_DATA_DIR=/data \
    CONSOLE_HOST=0.0.0.0

VOLUME /data
EXPOSE 4318

CMD ["python", "-m", "console"]
