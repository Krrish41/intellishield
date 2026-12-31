FROM rust:1-slim AS build
WORKDIR /src
COPY proxy/Cargo.toml proxy/Cargo.lock ./
COPY proxy/src src
RUN cargo build --release --locked

# Python services of the demo: shop, model worker and simulator
FROM python:3.13-slim AS services
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY ml_engine ml_engine
COPY mock_backend mock_backend
COPY simulator simulator
COPY dashboard/data/forest.json dashboard/data/forest.json
USER nobody

FROM debian:trixie-slim AS proxy
COPY --from=build /src/target/release/intellishield-proxy /usr/local/bin/
COPY dashboard /srv/dashboard
ENV INTELLISHIELD_DASHBOARD_DIR=/srv/dashboard
USER nobody
EXPOSE 8080 8081
CMD ["intellishield-proxy"]