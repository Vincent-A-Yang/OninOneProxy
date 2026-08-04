# Docker

Run OninOneProxy in a container. Build the image from source.

> **Attribution**: OninOneProxy is based on [9Router](https://github.com/decolua/9router) by decolua.

## 本机实际部署（优先读这段）

工作区当前推荐以 **本目录 `docker-compose.yml`** 为准：

| 项 | 值 |
|----|-----|
| 镜像 | **`oninoneproxy:local`**（compose build，不是文档其它处的 `latest` 示例） |
| 端口 | **127.0.0.1:20130** |
| 数据 | named volume **`oninoneproxy-data`** → `/app/data` |
| 配套 | `headroom` 服务，`HEADROOM_URL=http://headroom:8787` |
| 产品版本 | `package.json` → 0.5.20 |

```bash
# 全新机器首次部署需先建数据卷(compose 中该卷为 external,独立于编排生命周期,down -v 不误删)
docker volume create oninoneproxy-data
docker compose up -d --build
```

工作区总入口说明：仓库根目录旁的 `deploy/README.md`（若你在 monorepo 工作区打开）。  
**dev** 脚本端口为 **20127**；**compose 生产监听 20130**，请勿混用。

> 下列 “Quick start” 给出通用 `docker run` / bind-mount 示例，可与 compose 二选一；**以你实际采用的方式为准**，本机若已用 compose+named volume，无需再绑 `$HOME/.oninoneproxy`。

---

# Quick start

## Build image locally

```bash
docker build -t oninoneproxy:local .
# 可选同时打版本标签：docker tag oninoneproxy:local oninoneproxy:0.5.20
```

## Run container

```bash
docker run -d \
  -p 20130:20130 \
  -v "$HOME/.oninoneproxy:/app/data" \
  -e DATA_DIR=/app/data \
  --name oninoneproxy \
  oninoneproxy:local
```

App listens on port `20130`. Open: http://localhost:20130

## Using docker-compose

```bash
docker compose up -d --build
```

See `docker-compose.yml` for the full compose configuration（本仓库 compose 使用 `oninoneproxy:local` + `oninoneproxy-data` + headroom）。

## Manage container

```bash
docker logs -f oninoneproxy        # view logs
docker stop oninoneproxy           # stop
docker start oninoneproxy          # start again
docker rm -f oninoneproxy          # remove
```

## Data persistence

```bash
-v "$HOME/.oninoneproxy:/app/data" \
-e DATA_DIR=/app/data
```

Without `DATA_DIR`, the app falls back to `~/.oninoneproxy/` (macOS/Linux) or `%APPDATA%\oninoneproxy\` (Windows). In the container, `DATA_DIR=/app/data` makes the bind mount work.

Data layout under `$DATA_DIR/`:

```text
$DATA_DIR/
├── db/
│   ├── data.sqlite       # main SQLite database
│   └── backups/          # auto backups
└── ...                   # certs, logs, runtime configs
```

Host path: `$HOME/.oninoneproxy/db/data.sqlite`
Container path: `/app/data/db/data.sqlite`

## Optional env vars

```bash
docker run -d \
  -p 20130:20130 \
  -v "$HOME/.oninoneproxy:/app/data" \
  -e DATA_DIR=/app/data \
  -e PORT=20130 \
  -e HOSTNAME=0.0.0.0 \
  -e DEBUG=true \
  --name oninoneproxy \
  oninoneproxy:latest
```

## Optional Headroom sidecar

The OninOneProxy image does not bundle Python or Headroom. To use Headroom in Docker, run it as a separate service:

```yaml
services:
  oninoneproxy:
    build: .
    ports:
      - "20130:20130"
    volumes:
      - "$HOME/.oninoneproxy:/app/data"
    environment:
      DATA_DIR: /app/data
      HEADROOM_URL: http://headroom:8787
    depends_on:
      - headroom

  headroom:
    image: ghcr.io/chopratejas/headroom:latest
    ports:
      - "8787:8787"
```

In the dashboard, open `Endpoint` → `Token Saver` → `Headroom`, confirm the URL is `http://headroom:8787`, recheck status, then enable Headroom.

If Headroom runs on the Docker host instead of as a sidecar, use `http://host.docker.internal:8787` on macOS/Windows. On Linux, add `--add-host=host.docker.internal:host-gateway` or the equivalent compose `extra_hosts` entry.

## Update to latest

```bash
git pull
docker build -t oninoneproxy .
docker rm -f oninoneproxy
# re-run the quick start command
```

---

# For Developers

## Build image locally (test)

```bash
docker build -t oninoneproxy .

docker run --rm -p 20130:20130 \
  -v "$HOME/.oninoneproxy:/app/data" \
  -e DATA_DIR=/app/data \
  oninoneproxy
```