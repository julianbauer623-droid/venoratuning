# VenoraTuning – minimales, abhängigkeitsfreies Runtime-Image
FROM python:3.12-alpine

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=3000

WORKDIR /app

# Nur die öffentlichen Frontend-Dateien + Server kopieren
COPY server.py index.html offline.html sw.js manifest.webmanifest ./
COPY css ./css
COPY js ./js
COPY assets ./assets

EXPOSE 3000

CMD ["python", "server.py"]
