# One codebase for every Python SDK version under test: DBOS_VERSION picks the exact `dbos` release.
FROM python:3.13-slim
ARG DBOS_VERSION=3.7.0
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN pip install "dbos==${DBOS_VERSION}" && python -c "import importlib.metadata as m; print('dbos', m.version('dbos'))"
WORKDIR /app
COPY app.py fake.py ./
RUN useradd --create-home --uid 10001 app
USER app
CMD ["python", "app.py"]
