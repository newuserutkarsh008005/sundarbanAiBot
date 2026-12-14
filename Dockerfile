
FROM node:24-bookworm-slim

ENV PYTHON_BIN=/opt/venv/bin/python \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    python3-pip \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --include=dev

COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/python -m pip install --no-cache-dir -r requirements.txt

COPY . .
RUN npm run build

CMD ["sh", "-c", "base64 -d /etc/secrets/sundarban-academic-data.b64 | tar -xz -C /app && npm start"]
