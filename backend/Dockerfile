# Build the dependencies into a self-contained virtualenv that the runtime
# stage can copy without pip or the build toolchain.
FROM python:3.13-slim-bookworm AS builder

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

COPY requirements-runtime.txt .
COPY native/taskops_runattr.c /tmp/taskops_runattr.c
RUN pip install --no-cache-dir -r requirements-runtime.txt \
    && find /opt/venv -type d \( -name __pycache__ -o -name tests -o -name testing \) -prune -exec rm -rf {} + \
    && find /opt/venv -type f \( -name '*.pyc' -o -name '*.pyo' \) -delete \
    && rm -rf \
        /opt/venv/lib/python3.13/site-packages/pip \
        /opt/venv/lib/python3.13/site-packages/pip-*.dist-info \
        /opt/venv/lib/python3.13/site-packages/setuptools \
        /opt/venv/lib/python3.13/site-packages/setuptools-*.dist-info \
        /opt/venv/lib/python3.13/site-packages/wheel \
        /opt/venv/lib/python3.13/site-packages/wheel-*.dist-info \
        /opt/venv/bin/pip /opt/venv/bin/pip3 /opt/venv/bin/pip3.13 \
        /opt/venv/bin/wheel \
    && apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && mkdir -p /opt/runattr \
    && gcc -shared -fPIC -O2 -Wall -Wextra -Werror \
        -o /opt/runattr/libtaskops_runattr.so /tmp/taskops_runattr.c -ldl \
    && rm -f /tmp/taskops_runattr.c \
    && apt-get purge -y gcc libc6-dev \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

FROM python:3.13-slim-bookworm AS runtime

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    TASKOPS_RUNATTR_LIB=/opt/runattr/libtaskops_runattr.so

# Drop the base interpreter's pip in this layer: the runtime only needs to
# import the preinstalled packages from /opt/venv. The bash operator runs
# `bash -lc`, and a login shell resets PATH from /etc/profile, so re-add the
# venv through /etc/profile.d to keep `python` on the app environment.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash openssh-client libaio1 \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf \
        /usr/local/lib/python3.13/site-packages/pip \
        /usr/local/lib/python3.13/site-packages/pip-*.dist-info \
        /usr/local/lib/python3.13/site-packages/setuptools \
        /usr/local/lib/python3.13/site-packages/setuptools-*.dist-info \
        /usr/local/lib/python3.13/site-packages/wheel \
        /usr/local/lib/python3.13/site-packages/wheel-*.dist-info \
        /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.13 \
    && printf '%s\n' 'export PATH="/opt/venv/bin:$PATH"' > /etc/profile.d/venv.sh \
    && chmod 644 /etc/profile.d/venv.sh

# Unprivileged account for task-node subprocesses. It cannot read the
# root-owned credential.key or the api/worker /proc/<pid>/environ.
RUN groupadd --system --gid 10001 taskrunner \
    && useradd --system --uid 10001 --gid taskrunner \
        --home-dir /home/taskrunner --create-home --shell /usr/sbin/nologin taskrunner

# The builder already pruned pip, caches, test trees, and bytecode from the
# venv. Copying it here keeps .dist-info and the compiled extensions intact.
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/runattr/libtaskops_runattr.so /opt/runattr/libtaskops_runattr.so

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
