# syntax=docker/dockerfile:1
# WS-Gateway push proxy — multi-stage build.
# Builder stage compiles the Go binary; runtime stage runs it from scratch
# (distroless-style). The proxy persists registrations in SQLite
# (DB_PATH, see docker-compose.yml for the data volume) and makes outbound
# HTTPS calls to FCM + the Chatto server, so CA certificates are copied in.
FROM golang:1.26 AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/proxy ./cmd/proxy

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /out/proxy /proxy
EXPOSE 8080
ENTRYPOINT ["/proxy"]