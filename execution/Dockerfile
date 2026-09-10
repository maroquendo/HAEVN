FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8080 \
    MEDIA_LOCAL_DIR=/tmp/haevn-media

RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates ffmpeg util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 haevn \
    && mkdir -p /tmp/haevn-media \
    && chown -R haevn:haevn /tmp/haevn-media

WORKDIR /app
COPY requirements.txt ./requirements.txt
RUN pip install --no-cache-dir --requirement requirements.txt
COPY server.py local_media.py local_control.py smoke_local.py ./

USER haevn
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=12s --start-period=20s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('PORT', '8080') + '/api/haevn/health', timeout=10)"

CMD ["python", "server.py"]
