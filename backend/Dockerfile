FROM python:3.13-slim-bookworm

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash openssh-client \
    && rm -rf /var/lib/apt/lists/*

# Unprivileged account for task-node subprocesses. It cannot read the
# root-owned credential.key or the api/worker /proc/<pid>/environ.
RUN groupadd --system --gid 10001 taskrunner \
    && useradd --system --uid 10001 --gid taskrunner \
        --home-dir /home/taskrunner --create-home --shell /usr/sbin/nologin taskrunner

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY alembic.ini ./alembic.ini
COPY alembic ./alembic
COPY python_sdk ./python_sdk
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

EXPOSE 8765

HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=12 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/health')"

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8765"]
